# Plugin-declared tool descriptions and parameter display

A tool's business meaning is declared in its Extension and displayed generically by Ganyx; a separate K8s page is unnecessary. Both `defineCodeTool()` and `defineConnectedTool()` support optional `presentation`; older tools without it remain usable and fall back to raw parameters.

```ts
import { defineCodeTool } from './dist/apps/server/src/resource-authoring.js';

export default [defineCodeTool({
  pluginId: '@example/release', version: '1.0.0',
  name: 'set_release_paused',
  description: 'Set release paused state. Approval required.', // Description for the model
  sideEffects: 'write', // Controls native approval independently of display text
  presentation: {
    title: 'Pause or resume a release',
    description: 'Change the release state of the specified application without stopping existing instances.',
    warning: 'Resuming may continue existing changes; confirm the application and environment.',
  },
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['application', 'paused'],
    properties: {
      application: { type: 'string', title: 'Application name', description: 'Exact name of the application to operate on.' },
      paused: { type: 'boolean', title: 'Release state', description: 'true pauses, false resumes.',
        oneOf: [{ const: true, title: 'Pause release' }, { const: false, title: 'Resume release' }],
      },
    },
  },
  async execute(input) {
    // Run existing business code here; real writes still require individual Cortx approval.
    return { success: true, output: { application: input.application, paused: input.paused } };
  },
})];
```

The example execute only echoes parameters; it is not a real release system. For tools using personal credentials, use `defineConnectedTool()` instead; see [environments and tool connections](environments.md) for connection and secret declarations. Do not put keys in presentation fields, inputSchema, parameter defaults or model descriptions.

## Declarations and display

| Declaration | Purpose |
| --- | --- |
| `presentation.title` | Operation name, up to 160 characters |
| `presentation.description` | Operation explanation, up to 2048 characters |
| `presentation.warning` | Author-provided business risk warning, up to 2048 characters |
| `inputSchema.properties.*.title/description` | Parameter labels and help; original field names remain visible |
| `oneOf: [{const, title}]` | Display enum/boolean meanings while retaining actual values; still standard JSON Schema |
| `required` | Required marker in the tool catalog; does not populate runtime parameters |

These are optional, static plain-text declarations; HTML, JavaScript, interpolation expressions and templates are not executed. Parameter validation still uses the same inputSchema. The platform does not create another parameter protocol or resolve `$ref` to generate dynamic forms; complex or unsupported schemas still display raw values. The current display is a read-only parameter review, not a form for manually invoking tools.

The deployment catalog returns a contribution's `tool` field, containing name, inputSchema, sideEffects and presentation. The existing `schema` still refers only to Extension contribution installation options and must not be confused with invocation parameters. Ganyx uses the declarations to display Agent tool selection descriptions, parameter help, runtime tool events and parent/child Agent write approvals.

Runtime parameter cards show only fields actually received; `default` is not added as a submitted parameter. `false`, `0`, empty strings, null, arrays, nested objects and undeclared fields are retained. Undeclared fields are marked explicitly; deep or complex content falls back to complete JSON. Raw JSON and native events remain available in collapsible views. Truncated or invalid JSON is not repaired, and an approvable action must not be inferred from partial content.

## Versions and security

A Run's `toolDescriptors` pins the actual selected tool names, plugin IDs, contribution references, versions and static presentation snapshots; history does not query the current catalog to guess versions. When multiple descriptions share a name, none is selected incorrectly and the display falls back to raw values. Old Runs without this field remain readable; ordinary native factories that do not use the author shorthand also fall back to native events, retaining custom Web Renderer priority.

Each presentation schema is limited to 32,000 characters, with at most 128 per Run and 128,000 characters total. Exceeding these limits fails before Run creation, leaving no unvalidated Run record. Snapshots contain no connection configuration or credentials and continue to use Run authorization and redaction. Display text is not authorization: it cannot lower sideEffects, replace final parameters, broaden connection permissions or waive individual approval.

Approval parameters come from the native gate's final inputPreview; the model's tool invocation request in a tool event is not necessarily the final parameters after Hook processing, and the page distinguishes them. Only approvals for built-in private artifacts include artifactCallId. The page matches a unique file request using the current Run's call ID, tool name and native preview; before writing, the server also compares the complete parameters and rejects changes including those outside the preview. Approval remains bound to the original requestId and one execution, and the page cannot edit parameters. Reject if the parameters cannot be fully inspected.

All 14 K8s Extension tools declare English operations, parameters and risks in `extensions/kubernetes-presentation.ts`; this new version is uniformly `0.3.0` and does not replace the installed identities of old `0.1.0/0.2.0` versions. Resources pinned to older versions must retain the corresponding old deployment modules, or explicitly select the new version and republish; the platform does not silently upgrade. The plugin describes zero replicas, image changes, Pod deletion, pause/resume and node scheduling; actual namespace/RBAC/concurrency prerequisites and individual approvals remain unchanged.
