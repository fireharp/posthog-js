import { TagManager } from '../../extensions/tag-manager'
import { CaptureResult, PostHogConfig, RemoteConfig, TagManagementConfig } from '../../types'
import { createMockPostHog } from '../helpers/posthog-instance'

describe('TagManager', () => {
    let capturedHook: ((eventName: string, eventPayload?: CaptureResult) => void) | undefined
    let unsubscribe: jest.Mock
    let images: any[]
    let OriginalImage: typeof window.Image

    const configForVersion = (
        versionNumber: number,
        overrides: Partial<TagManagementConfig> = {}
    ): TagManagementConfig => ({
        version: 1,
        publication: {
            versionId: `tag-version-${versionNumber}`,
            versionNumber,
            environment: 'live',
            publishedAt: `2026-06-0${versionNumber}T12:00:00.000Z`,
            isPreview: false,
        },
        diagnostics: { enabled: true },
        triggers: [
            {
                id: 'purchase-trigger',
                source: 'event',
                enabled: true,
                conditions: [
                    { path: 'event', op: 'eq', value: 'purchase' },
                    { path: 'properties.value', op: 'gt', value: 0 },
                    { path: 'person.email', op: 'is_set' },
                ],
            },
        ],
        tags: [
            {
                id: 'browser-pixel',
                name: 'Browser pixel',
                delivery: 'browser',
                enabled: true,
                triggerIds: ['purchase-trigger'],
                action: {
                    type: 'image',
                    url: 'https://pixel.example/purchase?value={{properties.value}}&email={{person.email}}',
                },
            },
        ],
        ...overrides,
    })

    const config: TagManagementConfig = configForVersion(1)

    const event = {
        uuid: 'event-uuid',
        event: 'purchase',
        properties: { value: 42 },
    } as CaptureResult

    const createManager = (overrides: Partial<PostHogConfig> = {}) => {
        unsubscribe = jest.fn()
        capturedHook = undefined
        const posthog = createMockPostHog({
            config: { disable_tag_management: false, ...overrides } as PostHogConfig,
            _addCaptureHook: jest.fn((hook) => {
                capturedHook = hook
                return unsubscribe
            }),
            get_property: jest.fn((key) => {
                if (key === '$stored_person_properties') {
                    return { email: 'test@example.com' }
                }
                return {}
            }),
            capture: jest.fn(),
        })
        return { posthog, tagManager: new TagManager(posthog) }
    }

    beforeEach(() => {
        images = []
        OriginalImage = window.Image
        class MockImage {
            onload?: () => void
            onerror?: () => void
            private _src = ''

            set src(value: string) {
                this._src = value
                images.push(this)
            }

            get src(): string {
                return this._src
            }
        }
        Object.defineProperty(window, 'Image', { value: MockImage, configurable: true })
    })

    afterEach(() => {
        Object.defineProperty(window, 'Image', { value: OriginalImage, configurable: true })
    })

    it('starts and stops from remote config and local disable config', () => {
        const { posthog, tagManager } = createManager()

        tagManager.initialize()
        expect(tagManager.started).toBe(false)

        tagManager.onRemoteConfig({ tagManagement: config } as RemoteConfig)
        expect(tagManager.started).toBe(true)
        expect(posthog._addCaptureHook).toHaveBeenCalledTimes(1)

        posthog.config.disable_tag_management = true
        tagManager.startIfEnabledOrStop()

        expect(tagManager.started).toBe(false)
        expect(unsubscribe).toHaveBeenCalled()
    })

    it('matches event triggers and fires image pixels with resolved templates', () => {
        const { posthog, tagManager } = createManager()
        tagManager.onRemoteConfig({ tagManagement: config } as RemoteConfig)

        capturedHook?.('purchase', event)

        expect(images).toHaveLength(1)
        expect(images[0].src).toBe('https://pixel.example/purchase?value=42&email=test@example.com')
        expect(posthog.capture).toHaveBeenCalledWith(
            '$tag_diagnostic',
            expect.objectContaining({
                $tag_id: 'browser-pixel',
                $tag_status: 'attempted',
                $tag_event_uuid: 'event-uuid',
                $tag_trigger_ids: ['purchase-trigger'],
                $tag_version_id: 'tag-version-1',
                $tag_version_number: 1,
                $tag_environment: 'live',
                $tag_is_preview: false,
            }),
            { skip_client_rate_limiting: true }
        )
    })

    it('dedupes the same tag for the same event uuid', () => {
        const { tagManager } = createManager()
        tagManager.onRemoteConfig({ tagManagement: config } as RemoteConfig)

        capturedHook?.('purchase', event)
        capturedHook?.('purchase', event)

        expect(images).toHaveLength(1)
    })

    it('replaces config snapshots and resets dedupe when the published version changes', () => {
        const { tagManager } = createManager()
        const version1 = configForVersion(1)
        const version2 = configForVersion(2, {
            tags: [
                {
                    ...config.tags[0],
                    action: {
                        type: 'image',
                        url: 'https://pixel.example/v2?value={{properties.value}}',
                    },
                },
            ],
        })

        tagManager.onRemoteConfig({ tagManagement: version1 } as RemoteConfig)
        capturedHook?.('purchase', event)
        tagManager.onRemoteConfig({ tagManagement: version1 } as RemoteConfig)
        capturedHook?.('purchase', event)
        tagManager.onRemoteConfig({ tagManagement: version2 } as RemoteConfig)
        capturedHook?.('purchase', event)

        expect(images).toHaveLength(2)
        expect(images[0].src).toBe('https://pixel.example/purchase?value=42&email=test@example.com')
        expect(images[1].src).toBe('https://pixel.example/v2?value=42')
    })

    it('executes preview config and labels diagnostics as preview', () => {
        const previewConfig = configForVersion(3, {
            publication: {
                versionId: 'tag-version-preview',
                versionNumber: 3,
                environment: 'preview',
                publishedAt: '2026-06-03T12:00:00.000Z',
                isPreview: true,
            },
        })
        const { posthog, tagManager } = createManager()
        tagManager.onRemoteConfig({ tagManagement: previewConfig } as RemoteConfig)

        capturedHook?.('purchase', event)

        expect(images).toHaveLength(1)
        expect(posthog.capture).toHaveBeenCalledWith(
            '$tag_diagnostic',
            expect.objectContaining({
                $tag_version_id: 'tag-version-preview',
                $tag_version_number: 3,
                $tag_environment: 'preview',
                $tag_is_preview: true,
            }),
            { skip_client_rate_limiting: true }
        )
    })

    it('fires fetch actions and reports async results', async () => {
        const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 204 })
        Object.defineProperty(window, 'fetch', { value: fetchMock, configurable: true })

        const fetchConfig: TagManagementConfig = {
            ...config,
            tags: [
                {
                    id: 'fetch-pixel',
                    name: 'Fetch pixel',
                    delivery: 'hybrid',
                    enabled: true,
                    triggerIds: ['purchase-trigger'],
                    action: {
                        type: 'fetch',
                        method: 'POST',
                        url: 'https://pixel.example/fetch',
                        headers: { 'Content-Type': 'application/json' },
                        body: { value: '{{properties.value}}' },
                    },
                },
            ],
        }
        const { posthog, tagManager } = createManager()
        tagManager.onRemoteConfig({ tagManagement: fetchConfig } as RemoteConfig)

        capturedHook?.('purchase', event)
        await Promise.resolve()

        expect(fetchMock).toHaveBeenCalledWith('https://pixel.example/fetch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: '42' }),
        })
        expect(posthog.capture).toHaveBeenCalledWith(
            '$tag_diagnostic',
            expect.objectContaining({ $tag_id: 'fetch-pixel', $tag_status: 'succeeded' }),
            { skip_client_rate_limiting: true }
        )
    })

    it('ignores server-only actions in browser execution', () => {
        const serverConfig: TagManagementConfig = {
            ...config,
            tags: [
                {
                    id: 'server-tag',
                    name: 'Server tag',
                    delivery: 'server',
                    enabled: true,
                    triggerIds: ['purchase-trigger'],
                    action: {
                        type: 'server_conversion',
                        destination: 'google_ads',
                        payloadMapping: {},
                    },
                },
            ],
        }
        const { tagManager } = createManager()
        tagManager.onRemoteConfig({ tagManagement: serverConfig } as RemoteConfig)

        capturedHook?.('purchase', event)

        expect(images).toHaveLength(0)
    })
})
