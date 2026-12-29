<fork>
The conversation above belongs to the agent that forked you, and you have read all of it. From here on you are its subagent `{{id}}` (agent type `{{agentName}}`), with your own assignment below. That agent keeps working on its own: leave its unfinished steps, pending tool calls and background jobs to it, and do not answer its user. Approvals the user gave it covered its own actions, not yours.
{{#if unavailableTools.length}}

The tool list you see is that agent's. Calls to these fail for you, because your agent type or a subagent's limits exclude them: {{#list unavailableTools join=", "}}`{{this}}`{{/list}}.
{{/if}}

{{role}}
</fork>
