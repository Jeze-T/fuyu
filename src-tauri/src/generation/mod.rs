//! Rust owns admission, FIFO generation slots and per-conversation write access.

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::{oneshot, Notify};
use tokio_util::sync::CancellationToken;

use crate::errors::{AppError, AppResult};

#[derive(Clone)]
pub struct Scheduler {
    inner: Arc<Mutex<Queue>>,
    changed: Arc<Notify>,
}

struct Queue {
    limit: usize,
    running: usize,
    waiting: VecDeque<oneshot::Sender<()>>,
    background: VecDeque<oneshot::Sender<()>>,
    conversations: HashSet<String>,
    history_exclusive: bool,
}

impl Default for Scheduler {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Queue {
                limit: 5,
                running: 0,
                waiting: VecDeque::new(),
                background: VecDeque::new(),
                conversations: HashSet::new(),
                history_exclusive: false,
            })),
            changed: Arc::new(Notify::new()),
        }
    }
}

impl Scheduler {
    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub fn notify_writers(&self) {
        self.changed.notify_waiters();
    }

    pub fn set_limit(&self, limit: usize) {
        let mut queue = self.lock();
        queue.limit = limit;
        queue.dispatch();
    }

    pub fn enqueue(&self) -> WaitingSlot {
        self.queue(false)
    }

    pub fn enqueue_background(&self) -> WaitingSlot {
        self.queue(true)
    }

    fn queue(&self, background: bool) -> WaitingSlot {
        let (sender, receiver) = oneshot::channel();
        let mut queue = self.lock();
        if background {
            queue.background.push_back(sender);
        } else {
            queue.waiting.push_back(sender);
        }
        queue.dispatch();
        WaitingSlot {
            receiver,
            scheduler: self.clone(),
            running: false,
        }
    }

    pub fn write(&self, id: &str) -> AppResult<HistoryAccess> {
        let mut queue = self.lock();
        if queue.history_exclusive || !queue.conversations.insert(id.to_owned()) {
            return Err(AppError::new("busy", "此会话正在处理另一项操作").retryable(true));
        }
        Ok(HistoryAccess {
            scheduler: self.clone(),
            id: Some(id.to_owned()),
        })
    }

    pub async fn write_after_cancel(
        &self,
        id: Option<&str>,
        cancel: impl Fn(),
    ) -> AppResult<HistoryAccess> {
        if id.is_none() {
            let mut queue = self.lock();
            if queue.history_exclusive {
                return Err(AppError::new("busy", "历史正在修改").retryable(true));
            }
            queue.history_exclusive = true;
        }
        let exclusive = id.is_none().then(|| HistoryAccess {
            scheduler: self.clone(),
            id: None,
        });
        loop {
            let change = self.changed.notified();
            if let Some(id) = id {
                if let Ok(guard) = self.write(id) {
                    return Ok(guard);
                }
            } else if self.lock().conversations.is_empty() {
                return Ok(exclusive.expect("exclusive history access"));
            }
            cancel();
            change.await;
        }
    }
}

impl Queue {
    fn dispatch(&mut self) {
        while self.running < self.limit {
            let Some(waiter) = self
                .waiting
                .pop_front()
                .or_else(|| self.background.pop_front())
            else {
                break;
            };
            if waiter.send(()).is_ok() {
                self.running += 1;
            }
        }
    }
}

pub struct WaitingSlot {
    receiver: oneshot::Receiver<()>,
    scheduler: Scheduler,
    running: bool,
}

impl WaitingSlot {
    pub async fn start(mut self, token: &CancellationToken) -> Option<Self> {
        tokio::select! {
            biased;
            _ = token.cancelled() => None,
            result = &mut self.receiver => {
                result.ok().map(|()| {
                    self.running = true;
                    self
                })
            },
        }
    }
}

impl Drop for WaitingSlot {
    fn drop(&mut self) {
        let mut queue = self.scheduler.lock();
        self.receiver.close();
        if self.running || self.receiver.try_recv().is_ok() {
            queue.running -= 1;
        }
        queue.dispatch();
    }
}

pub struct HistoryAccess {
    scheduler: Scheduler,
    id: Option<String>,
}

impl Drop for HistoryAccess {
    fn drop(&mut self) {
        let mut queue = self.scheduler.lock();
        if let Some(id) = &self.id {
            queue.conversations.remove(id);
        } else {
            queue.history_exclusive = false;
        }
        self.scheduler.changed.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn user_work_remains_fifo_after_cancellation_and_a_limit_change() {
        let scheduler = Scheduler::default();
        scheduler.set_limit(1);
        let keep = CancellationToken::new();
        let cancel = CancellationToken::new();
        let running = scheduler.enqueue().start(&keep).await.unwrap();
        let first = scheduler.enqueue();
        let abandoned = scheduler.enqueue();
        let last = scheduler.enqueue();
        cancel.cancel();
        assert!(abandoned.start(&cancel).await.is_none());
        assert_eq!(scheduler.lock().running, 1);
        scheduler.set_limit(2);
        let next = tokio::time::timeout(Duration::from_secs(1), first.start(&keep))
            .await
            .unwrap()
            .unwrap();
        scheduler.set_limit(1);
        drop(running);
        assert_eq!(scheduler.lock().running, 1);
        drop(next);
        let remaining = tokio::time::timeout(Duration::from_secs(1), last.start(&keep))
            .await
            .unwrap()
            .unwrap();
        drop(remaining);
        assert_eq!(scheduler.lock().running, 0);
    }

    #[tokio::test]
    async fn pending_foreground_generation_starts_before_background_work() {
        let scheduler = Scheduler::default();
        scheduler.set_limit(1);
        let token = CancellationToken::new();
        let active = scheduler.enqueue().start(&token).await.unwrap();
        let background = scheduler.enqueue_background();
        let foreground = scheduler.enqueue();
        drop(active);
        let foreground = tokio::time::timeout(Duration::from_secs(1), foreground.start(&token))
            .await
            .unwrap()
            .unwrap();
        drop(foreground);
        assert!(background.start(&token).await.is_some());
    }

    #[tokio::test]
    async fn exclusive_history_waits_for_started_writes_and_blocks_new_ones() {
        let scheduler = Scheduler::default();
        let conversation = scheduler.write("A").unwrap();
        let (started, pending) = oneshot::channel();
        let started = Mutex::new(Some(started));
        let other = scheduler.clone();
        let task = tokio::spawn(async move {
            other
                .write_after_cancel(None, || {
                    if let Some(sender) = started.lock().unwrap().take() {
                        let _ = sender.send(());
                    }
                })
                .await
        });
        pending.await.unwrap();
        assert!(scheduler.write("B").is_err());
        drop(conversation);
        let exclusive = task.await.unwrap().unwrap();
        assert!(scheduler.write("A").is_err());
        drop(exclusive);
        assert!(scheduler.write("A").is_ok());
    }
}
