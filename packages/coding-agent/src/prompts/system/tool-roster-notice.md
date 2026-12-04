<system-notice>
{{#if coldLegacy}}
[prompt preservation unavailable] This legacy subagent has no effective request/schema snapshot and its latest recorded request activity is older than one hour. It was revived normally with live tool implementations, not cache-preserved. The next actual request will capture a fresh session_init snapshot. Do not claim that historical tool schemas were reconstructed or that the old cache prefix was preserved.
{{else}}
{{#if availabilityChanged}}
<roster Δ{{#if added}} +{{added}}{{/if}}{{#if removed}} −{{removed}}{{/if}}>
{{/if}}
{{#if changed}}
Tool schemas changed since the last reconciliation: {{changed}}. The request still declares the earlier schema for cache affinity, so the current implementation -- not the schema in your context -- is authoritative: re-read a changed tool's current signature before relying on an argument it no longer accepts.
{{/if}}
{{#if changedSources}}
Instruction sources changed since the last reconciliation: {{changedSources}}. The preserved prefix carries their earlier text; the appended lines below are current where they differ.
{{/if}}
{{#if environment}}
[environment changed] OS={{environment.platform}} arch={{environment.arch}} host={{environment.host}} cwd={{environment.cwd}} date={{environment.date}}.
Current environment updates below supersede the source's environment descriptions. Retaining the original prompt cannot truly retract earlier instructions; do not treat removed tools/services/skills as executable authority.
{{#if removedLines}}
Source system-prompt lines no longer current:
{{removedLines}}
{{/if}}
{{#if addedLines}}
Current destination system-prompt lines (including AGENTS, skills and services where changed):
{{addedLines}}
{{/if}}
{{/if}}
{{/if}}
</system-notice>
