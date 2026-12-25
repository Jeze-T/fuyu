use crate::agent::context::estimate_tokens;
use crate::diagnostics::LogBuffer;
use crate::storage::config::{AppConfig, Skill};
use crate::storage::database::Database;
use crate::tools::registry::{self, ToolAvailability, ToolContext, ToolDefinition};

pub(super) struct PreparedTools {
    pub schema: serde_json::Value,
    pub context: ToolContext,
    pub token_cost: usize,
    definitions: Vec<ToolDefinition>,
}

impl PreparedTools {
    pub async fn load(
        db: &Database,
        config: &AppConfig,
        skill: Option<&Skill>,
        logs: &LogBuffer,
    ) -> Self {
        let search_endpoint = config
            .web_search_endpoint
            .clone()
            .filter(|value| !value.trim().is_empty());
        let proxy_url = config
            .proxy_url
            .clone()
            .filter(|value| !value.trim().is_empty());
        let knowledge_base = db.kb_document_count().unwrap_or(0) > 0;
        let tool_whitelist = skill
            .filter(|skill| skill.restricts_tools())
            .map(|skill| skill.tools.clone());
        let mcp = crate::commands::mcp::shared_manager(logs);
        let definitions: Vec<_> = mcp
            .cached_tools()
            .await
            .iter()
            .map(|tool| {
                let server = crate::mcp::protocol::split_tool_name(&tool.name)
                    .map(|(server, _)| server.to_string())
                    .unwrap_or_default();
                registry::mcp_tool_definition(tool, &server)
            })
            .collect();
        let schema = registry::to_openai_tools_with_extra(
            ToolAvailability {
                web_search: search_endpoint.is_some(),
                knowledge_base,
                memory: config.memory_enabled,
            },
            &definitions,
            tool_whitelist.as_deref(),
        );
        Self {
            token_cost: estimate_tokens(&schema.to_string()),
            schema,
            definitions,
            context: ToolContext {
                search_endpoint,
                proxy_url,
                knowledge_base: knowledge_base.then(|| db.clone()),
                memory: config.memory_enabled.then(|| db.clone()),
                mcp: Some(mcp),
                allowed: tool_whitelist,
            },
        }
    }

    pub fn find(&self, name: &str) -> Option<ToolDefinition> {
        let advertised = self
            .schema
            .as_array()?
            .iter()
            .any(|tool| tool["function"]["name"].as_str() == Some(name));
        if !advertised {
            return None;
        }
        registry::find(name).or_else(|| {
            self.definitions
                .iter()
                .find(|definition| definition.name == name)
                .cloned()
        })
    }
}
