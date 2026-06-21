import { BrowserContext, Request } from '@playwright/test'
import { expect, test } from './utils/posthog-playwright-test-base'
import { pollUntilCondition } from './utils/event-capture-utils'
import { start } from './utils/setup'
import type { TagManagementConfig } from '@/types'

type PixelRequest = {
    url: string
    method: string
    postData: string | null
    headers: Record<string, string>
}

const playgroundUrl = '/playground/tag-management/index.html?utm_source=ads'
const pixelGif = Buffer.from('R0lGODlhAQABAPAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64')

const recordPixelRequest = (request: Request): PixelRequest => ({
    url: request.url(),
    method: request.method(),
    postData: request.postData(),
    headers: request.headers(),
})

const tagParam = (request: PixelRequest): string | null => new URL(request.url).searchParams.get('tag')

const pixelCount = (requests: PixelRequest[], tag: string): number => {
    return requests.filter((request) => tagParam(request) === tag).length
}

const publicationForVersion = (versionNumber: number): TagManagementConfig['publication'] => ({
    versionId: `tag-version-${versionNumber}`,
    versionNumber,
    environment: 'live',
    publishedAt: `2026-06-${String(versionNumber).padStart(2, '0')}T12:00:00.000Z`,
    isPreview: false,
})

const buildTagManagementConfig = (fetchPhase = 'initial', versionNumber = 1): TagManagementConfig => ({
    version: 1,
    publication: publicationForVersion(versionNumber),
    diagnostics: { enabled: true },
    triggers: [
        {
            id: 'purchase-trigger',
            source: 'event',
            enabled: true,
            conditions: [
                { path: 'event', op: 'eq', value: 'purchase' },
                { path: 'properties.currency', op: 'neq', value: 'EUR' },
                { path: 'properties.value', op: 'gt', value: 50 },
                { path: 'properties.value', op: 'gte', value: 50 },
                { path: 'properties.value', op: 'lt', value: 100 },
                { path: 'properties.value', op: 'lte', value: 99 },
                { path: 'properties.items', op: 'contains', value: 'sku-1' },
                { path: 'properties.slug', op: 'starts_with', value: 'post' },
                { path: 'properties.slug', op: 'ends_with', value: 'hog' },
                { path: 'properties.missing', op: 'not_set' },
            ],
        },
        {
            id: 'product-page-trigger',
            source: 'page',
            enabled: true,
            conditions: [{ path: 'pathname', op: 'starts_with', value: '/playground/tag-management/' }],
        },
        {
            id: 'person-trigger',
            source: 'person',
            enabled: true,
            conditions: [
                { path: 'event', op: 'eq', value: 'qualified-lead' },
                { path: 'person.email', op: 'matches', value: '@example\\.com$' },
                { path: 'person.plan', op: 'eq', value: 'paid' },
            ],
        },
        {
            id: 'all-events-trigger',
            source: 'event',
            enabled: true,
            conditions: [{ path: 'event', op: 'is_set' }],
        },
        {
            id: 'disabled-trigger',
            source: 'event',
            enabled: false,
            conditions: [{ path: 'event', op: 'eq', value: 'purchase' }],
        },
    ],
    tags: [
        {
            id: 'page-image',
            name: 'Page image',
            delivery: 'browser',
            enabled: true,
            triggerIds: ['product-page-trigger'],
            action: {
                type: 'image',
                url: '/tag-pixel/image?tag=page',
            },
        },
        {
            id: 'purchase-image',
            name: 'Purchase image',
            delivery: 'browser',
            enabled: true,
            triggerIds: ['purchase-trigger'],
            action: {
                type: 'image',
                url: '/tag-pixel/image?tag=purchase&value={{properties.value}}&email={{person.email}}&uuid={{uuid}}',
            },
        },
        {
            id: 'purchase-fetch',
            name: 'Purchase fetch',
            delivery: 'hybrid',
            enabled: true,
            triggerIds: ['purchase-trigger'],
            action: {
                type: 'fetch',
                method: 'POST',
                url: `/tag-pixel/fetch?tag=hybrid&phase=${fetchPhase}`,
                headers: { 'Content-Type': 'application/json', 'X-Tag-Currency': '{{properties.currency}}' },
                body: {
                    event: '{{event}}',
                    value: '{{properties.value}}',
                    path: '{{pathname}}',
                },
            },
        },
        {
            id: 'person-fetch',
            name: 'Person fetch',
            delivery: 'browser',
            enabled: true,
            triggerIds: ['person-trigger'],
            action: {
                type: 'fetch',
                method: 'POST',
                url: '/tag-pixel/fetch?tag=person',
                headers: { 'Content-Type': 'application/json' },
                body: { email: '{{person.email}}', plan: '{{person.plan}}' },
            },
        },
        {
            id: 'all-events-image',
            name: 'All events image',
            delivery: 'browser',
            enabled: true,
            triggerIds: ['all-events-trigger'],
            action: {
                type: 'image',
                url: '/tag-pixel/image?tag=all&event={{event}}',
            },
        },
        {
            id: 'server-only',
            name: 'Server only',
            delivery: 'server',
            enabled: true,
            triggerIds: ['purchase-trigger'],
            action: {
                type: 'server_conversion',
                destination: 'google_ads',
                payloadMapping: {},
            },
        },
        {
            id: 'disabled-tag',
            name: 'Disabled tag',
            delivery: 'browser',
            enabled: false,
            triggerIds: ['purchase-trigger'],
            action: {
                type: 'image',
                url: '/tag-pixel/image?tag=disabled-tag',
            },
        },
        {
            id: 'disabled-trigger-tag',
            name: 'Disabled trigger tag',
            delivery: 'browser',
            enabled: true,
            triggerIds: ['disabled-trigger'],
            action: {
                type: 'image',
                url: '/tag-pixel/image?tag=disabled-trigger',
            },
        },
    ],
})

const installPixelRoutes = async (context: BrowserContext, requests: PixelRequest[]) => {
    await context.route('**/tag-pixel/image**', (route) => {
        requests.push(recordPixelRequest(route.request()))
        return route.fulfill({
            status: 200,
            contentType: 'image/gif',
            body: pixelGif,
        })
    })

    await context.route('**/tag-pixel/fetch**', (route) => {
        requests.push(recordPixelRequest(route.request()))
        return route.fulfill({
            status: 204,
            headers: {
                'Access-Control-Allow-Origin': '*',
            },
        })
    })
}

test.describe('tag management browser execution', () => {
    test('fires browser pixels from remote config and respects runtime gating', async ({ page, context }) => {
        const pixelRequests: PixelRequest[] = []
        await installPixelRoutes(context, pixelRequests)

        await start(
            {
                url: playgroundUrl,
                options: {
                    autocapture: false,
                    capture_pageview: true,
                    remote_config_refresh_interval_ms: 0,
                },
                flagsResponseOverrides: { tagManagement: buildTagManagementConfig() },
                runAfterPostHogInit: async (page) => {
                    await page.evaluate(() => {
                        ;(window as any).posthog.setPersonPropertiesForFlags(
                            { email: 'buyer@example.com', plan: 'paid' },
                            false
                        )
                    })
                },
            },
            page,
            context
        )

        await pollUntilCondition(page, () => page.evaluate(() => (window as any).posthog.tagManagementStarted()))
        expect(await page.evaluate(() => (window as any).posthog.tagManagementStarted())).toBe(true)
        await page.evaluate(() => {
            ;(window as any).posthog.capture('$pageview', { title: document.title })
        })
        await pollUntilCondition(page, () => pixelCount(pixelRequests, 'page') === 1)

        await page.click('[data-cy-purchase]')
        await pollUntilCondition(page, () => pixelCount(pixelRequests, 'purchase') === 1)
        await pollUntilCondition(page, () => pixelCount(pixelRequests, 'hybrid') === 1)

        const purchaseImage = pixelRequests.find((request) => tagParam(request) === 'purchase')
        expect(new URL(purchaseImage!.url).searchParams.get('value')).toBe('99')
        expect(new URL(purchaseImage!.url).searchParams.get('email')).toBe('buyer@example.com')

        const hybridFetch = pixelRequests.find((request) => tagParam(request) === 'hybrid')
        expect(hybridFetch?.method).toBe('POST')
        expect(hybridFetch?.headers['x-tag-currency']).toBe('USD')
        expect(JSON.parse(hybridFetch!.postData!)).toEqual({
            event: 'purchase',
            value: '99',
            path: '/playground/tag-management/index.html',
        })

        await page.click('[data-cy-low-value-purchase]')
        await page.waitForTimeout(250)
        expect(pixelCount(pixelRequests, 'purchase')).toBe(1)
        expect(pixelCount(pixelRequests, 'hybrid')).toBe(1)

        await page.click('[data-cy-qualified-lead]')
        await pollUntilCondition(page, () => pixelCount(pixelRequests, 'person') === 1)
        const personFetch = pixelRequests.find((request) => tagParam(request) === 'person')
        expect(JSON.parse(personFetch!.postData!)).toEqual({ email: 'buyer@example.com', plan: 'paid' })

        expect(pixelCount(pixelRequests, 'disabled-tag')).toBe(0)
        expect(pixelCount(pixelRequests, 'disabled-trigger')).toBe(0)
        expect(pixelRequests.some((request) => request.url.includes('server-only'))).toBe(false)

        await expect
            .poll(async () => {
                const capturedEvents = await page.capturedEvents()
                return capturedEvents.some((event) => event.event === '$tag_diagnostic')
            })
            .toBe(true)
        await page.waitForTimeout(250)
        expect(pixelRequests.some((request) => request.url.includes('$tag_diagnostic'))).toBe(false)

        const countBeforeStop = pixelRequests.length
        await page.click('[data-cy-stop]')
        expect(await page.evaluate(() => (window as any).posthog.tagManagementStarted())).toBe(false)
        await page.click('[data-cy-purchase]')
        await page.waitForTimeout(250)
        expect(pixelRequests).toHaveLength(countBeforeStop)

        await page.click('[data-cy-start]')
        expect(await page.evaluate(() => (window as any).posthog.tagManagementStarted())).toBe(true)
        await page.click('[data-cy-purchase]')
        await pollUntilCondition(page, () => pixelCount(pixelRequests, 'purchase') === 2)
    })

    test('replaces active tag config on remote-config refresh', async ({ page, context }) => {
        const pixelRequests: PixelRequest[] = []
        const tagManagement = buildTagManagementConfig('initial')
        await installPixelRoutes(context, pixelRequests)

        await start(
            {
                url: playgroundUrl,
                options: {
                    autocapture: false,
                    capture_pageview: false,
                    remote_config_refresh_interval_ms: 100,
                },
                flagsResponseOverrides: { tagManagement },
            },
            page,
            context
        )

        await page.click('[data-cy-purchase]')
        await pollUntilCondition(page, () => pixelCount(pixelRequests, 'hybrid') === 1)

        tagManagement.tags = [
            {
                id: 'replacement-image',
                name: 'Replacement image',
                delivery: 'browser',
                enabled: true,
                triggerIds: ['purchase-trigger'],
                action: {
                    type: 'image',
                    url: '/tag-pixel/image?tag=replacement&value={{properties.value}}',
                },
            },
        ]
        tagManagement.publication = publicationForVersion(2)

        await pollUntilCondition(
            page,
            async () => {
                await page.click('[data-cy-purchase]')
                return pixelCount(pixelRequests, 'replacement') >= 1
            },
            200,
            0,
            25
        )

        const hybridCountAfterRefresh = pixelCount(pixelRequests, 'hybrid')
        const purchaseCountAfterRefresh = pixelCount(pixelRequests, 'purchase')
        const replacementCountAfterRefresh = pixelCount(pixelRequests, 'replacement')

        await page.click('[data-cy-purchase]')
        await pollUntilCondition(page, () => pixelCount(pixelRequests, 'replacement') > replacementCountAfterRefresh)
        expect(pixelCount(pixelRequests, 'hybrid')).toBe(hybridCountAfterRefresh)
        expect(pixelCount(pixelRequests, 'purchase')).toBe(purchaseCountAfterRefresh)
    })
})
