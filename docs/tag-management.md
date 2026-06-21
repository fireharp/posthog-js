# Tag Management Execution Model

Tag management is a shared backend and SDK feature. The backend owns workspaces, publishing, GTM imports, server execution, and diagnostics aggregation. `posthog-js` consumes the active published remote-config snapshot for an environment, evaluates reusable triggers against captured browser events, and fires browser-safe pixel actions.

## Execution Flow

```mermaid
sequenceDiagram
    participant UI as Tag Management UI
    participant API as Backend/API
    participant SDK as posthog-js
    participant TM as TagManager extension
    participant Server as Server tag executor
    participant Vendor as External destination
    participant Diag as Diagnostics store

    UI->>API: Save workspace tags/triggers/imports/consent draft
    API->>API: Validate draft and create immutable TagVersion
    API->>API: Publish TagVersion to live or preview environment
    API-->>SDK: Remote config serves active environment tagManagement snapshot
    SDK->>TM: onRemoteConfig(tagManagement)
    TM->>TM: Atomically replace active config snapshot
    SDK->>TM: eventCaptured(final event payload)
    TM->>TM: Match triggers, resolve templates, dedupe
    TM->>Vendor: Fire browser image/fetch pixel
    TM->>Diag: Best-effort attempt/result event
    API->>Server: Match same triggers for server/hybrid tags
    Server->>Vendor: Fire server conversion
    Server->>Diag: Attempt/result
```

## Shared Schema

The backend publishes browser-executable config through remote config as `tagManagement?: TagManagementConfig | false`. `version: 1` is the SDK wire schema version. Product publication identity lives separately under `publication`, so published version numbers do not collide with SDK schema versions. The shared TypeScript types live in `@posthog/types`.

```ts
export type TagManagementConfig = {
    version: 1
    publication: {
        versionId: string
        versionNumber: number
        environment: 'live' | 'preview' | string
        publishedAt?: string
        isPreview?: boolean
    }
    triggers: TagTrigger[]
    tags: TagDefinition[]
    diagnostics?: { enabled: boolean; sampleRate?: number }
}

export type TagTrigger = {
    id: string
    name?: string
    source: 'event' | 'page' | 'person'
    enabled: boolean
    conditions: TagCondition[]
}

export type TagCondition = {
    path: string
    op:
        | 'eq'
        | 'neq'
        | 'gt'
        | 'gte'
        | 'lt'
        | 'lte'
        | 'contains'
        | 'starts_with'
        | 'ends_with'
        | 'matches'
        | 'is_set'
        | 'not_set'
    value?: string | number | boolean
}

export type TagDefinition = {
    id: string
    name: string
    provider?: string
    delivery: 'browser' | 'server' | 'hybrid'
    enabled: boolean
    triggerIds: string[]
    consent?: { status: 'granted' | 'denied' | 'partial' | 'unknown'; failClosed?: boolean }
    action: BrowserTagAction | ServerTagAction
}
```

## Backend Contract

- Store mutable workspace drafts for tags, triggers, imports, consent/config state, delivery type, provider metadata, enabled flags, and diagnostics settings.
- Drafts and workspaces are backend-only. Normal SDK remote config only emits published versions.
- Creating a version validates the workspace, freezes an immutable `TagVersion`, and compiles browser-safe SDK config.
- Publishing points an environment such as `live` or `preview` at a `TagVersion`.
- Rollback means republishing an older immutable version to the target environment.
- Compile SDK remote config with only browser-executable tags: `delivery: 'browser' | 'hybrid'` and actions of type `image` or `fetch`.
- Preview/debug may serve a preview config, clearly marked with `publication.environment` and `publication.isPreview`.
- Execute backend-owned tags for `delivery: 'server' | 'hybrid'` against ingested events using the same trigger schema.
- Translate GTM imports into canonical PostHog tags/triggers. The JS SDK does not parse GTM exports.
- Ingest diagnostics from browser and server paths with tag ID, event UUID, matched trigger IDs, status, and error reason.
- Preserve published-version metadata so SDK refreshes can atomically replace active config and diagnostics can identify the active version.

## SDK Contract

- `disable_tag_management` defaults to `false`. `startTagManagement()` and `stopTagManagement()` update that config, matching session-recording style controls.
- `TagManager` subscribes to final `eventCaptured` payloads after `before_send` and before ingestion enqueue/send.
- Browser execution supports image pixels and `fetch` actions only. Script injection and arbitrary JavaScript execution are out of scope.
- Treat `tagManagement` as a complete immutable snapshot. Remote-config refresh replaces the active snapshot instead of merging with prior config.
- The SDK evaluates event triggers against all events, page triggers against `$pageview`, and person triggers against stored person properties during event handling.
- Template paths resolve from event context such as `event`, `uuid`, `properties.*`, `person.*`, `groups.*`, `url`, and `pathname`.
- Browser dedupe is keyed by `event.uuid + tag.id`; diagnostics events are ignored to avoid recursive firing.
- Clear browser dedupe state only when the active publication identity changes.
- Remote config refresh re-fetches config, not only feature flags, so changed tag definitions apply in long-running browser sessions.

## Diagnostics

When diagnostics are enabled in config, the SDK sends best-effort `$tag_diagnostic` events for browser tag attempts and results. Each diagnostic includes publication metadata as `$tag_version_id`, `$tag_version_number`, `$tag_environment`, and `$tag_is_preview`. Diagnostics never block `capture()`, and failed diagnostics are logged only in SDK debug logging.

The server executor should emit equivalent diagnostic records for server and hybrid execution so the UI can show health, match rate, and firing errors across both delivery paths.

## Browser E2E Verification

The browser SDK has a static playground at `packages/browser/playground/tag-management/index.html` and Playwright coverage in `packages/browser/playwright/mocked/tag-management.spec.ts`.

Run the targeted browser verification with:

```bash
pnpm --dir packages/browser exec playwright test playwright/mocked/tag-management.spec.ts --project chromium
```

The e2e suite loads the built `array.full.js` bundle through the existing playground web server, serves `tagManagement` through the remote config mock, and verifies browser-visible behavior:

- page, event, and person trigger matching
- condition operator coverage across equality, inequality, numeric comparison, contains, prefix/suffix, regex, set, and not-set checks
- image pixel and `fetch` action execution
- template resolution from event properties, person properties, UUID, and pathname
- disabled tags, disabled triggers, and server-only tags staying browser-silent
- `$tag_diagnostic` events not causing recursive tag firing
- `stopTagManagement()` and `startTagManagement()` gating behavior
- remote-config refresh replacing active published snapshots without a reload

## V1 Limits

- Consent is config-driven. The SDK does not infer consent state.
- Browser tags execute only image and fetch actions.
- GTM import parsing, server conversions, and aggregated diagnostics are backend-owned.
- The SDK consumes published compiled snapshots; it does not create, compare, restore, or publish versions.
