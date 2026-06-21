import { isArray, isNullish, isNumber, isObject, isString } from '@posthog/core'
import { EVENT_PAGEVIEW } from '../constants'
import { PostHog } from '../posthog-core'
import {
    BrowserTagAction,
    CaptureResult,
    JsonType,
    Properties,
    RemoteConfig,
    TagCondition,
    TagDefinition,
    TagManagementConfig,
    TagTrigger,
} from '../types'
import { location, window } from '../utils/globals'
import { createLogger } from '../utils/logger'
import type { Extension } from './types'

const logger = createLogger('[PostHog TagManager]')
const DIAGNOSTIC_EVENT = '$tag_diagnostic'
const MAX_DEDUPE_KEYS = 1000

type TagContext = {
    event: string
    uuid?: string
    timestamp?: Date
    properties: Properties
    person: Properties
    groups: Record<string, any>
    url?: string
    pathname?: string
    search?: string
    hash?: string
}

type DiagnosticStatus = 'attempted' | 'succeeded' | 'failed' | 'skipped'

export class TagManager implements Extension {
    private _tagConfig?: TagManagementConfig
    private _activePublicationIdentity?: string
    private _unsubscribe?: () => void
    private _dedupeKeys = new Set<string>()
    private _dedupeKeyQueue: string[] = []

    constructor(private readonly _instance: PostHog) {}

    public get started(): boolean {
        return !!this._unsubscribe
    }

    public get isEnabled(): boolean {
        return !this._instance.config.disable_tag_management && !!this._tagConfig
    }

    public initialize(): void {
        this.startIfEnabledOrStop()
    }

    public onRemoteConfig(response: RemoteConfig): void {
        const tagConfig = response.tagManagement || undefined
        const nextPublicationIdentity = this._publicationIdentity(tagConfig)
        if (this._activePublicationIdentity !== nextPublicationIdentity) {
            this._dedupeKeys.clear()
            this._dedupeKeyQueue = []
        }
        this._tagConfig = tagConfig
        this._activePublicationIdentity = nextPublicationIdentity
        this.startIfEnabledOrStop()
    }

    public startIfEnabledOrStop(): void {
        if (!this.isEnabled) {
            this.stop()
            return
        }

        if (!this._unsubscribe) {
            this._unsubscribe = this._instance._addCaptureHook((_eventName, eventPayload) => {
                if (eventPayload) {
                    this._onCapturedEvent(eventPayload)
                }
            })
        }
    }

    public stop(): void {
        this._unsubscribe?.()
        this._unsubscribe = undefined
    }

    private _onCapturedEvent(event: CaptureResult): void {
        if (!this._tagConfig || !this.started || event.event === DIAGNOSTIC_EVENT) {
            return
        }

        const context = this._contextForEvent(event)
        const matchedTriggerIds = this._matchingTriggers(event, context).map((trigger) => trigger.id)
        if (!matchedTriggerIds.length) {
            return
        }

        const matchedTriggerIdsSet = new Set(matchedTriggerIds)
        for (const tag of this._tagConfig.tags) {
            if (!this._shouldFireTag(tag, matchedTriggerIdsSet)) {
                continue
            }

            const dedupeKey = `${event.uuid}:${tag.id}`
            if (!this._markDedupeKey(dedupeKey)) {
                continue
            }

            try {
                this._fireTag(tag, event, context, matchedTriggerIds)
            } catch (error) {
                logger.error('Error while firing tag', tag.id, error)
                this._reportDiagnostic('failed', tag, event, matchedTriggerIds, error)
            }
        }
    }

    private _matchingTriggers(event: CaptureResult, context: TagContext): TagTrigger[] {
        return this._tagConfig!.triggers.filter((trigger) => {
            if (!trigger.enabled || !this._triggerSourceMatches(trigger, event)) {
                return false
            }
            return trigger.conditions.every((condition) => this._conditionMatches(condition, context))
        })
    }

    private _triggerSourceMatches(trigger: TagTrigger, event: CaptureResult): boolean {
        if (trigger.source === 'page') {
            return event.event === EVENT_PAGEVIEW
        }
        return trigger.source === 'event' || trigger.source === 'person'
    }

    private _conditionMatches(condition: TagCondition, context: TagContext): boolean {
        const actualValue = this._getPath(context, condition.path)
        const expectedValue = condition.value

        if (condition.op === 'is_set') {
            return !isNullish(actualValue) && actualValue !== ''
        }
        if (condition.op === 'not_set') {
            return isNullish(actualValue) || actualValue === ''
        }
        if (condition.op === 'eq') {
            return actualValue === expectedValue
        }
        if (condition.op === 'neq') {
            return actualValue !== expectedValue
        }

        if (condition.op === 'contains') {
            if (isArray(actualValue)) {
                return actualValue.indexOf(expectedValue) !== -1
            }
            return (
                isString(actualValue) && !isNullish(expectedValue) && actualValue.indexOf(String(expectedValue)) !== -1
            )
        }

        if (condition.op === 'starts_with') {
            return isString(actualValue) && !isNullish(expectedValue) && actualValue.startsWith(String(expectedValue))
        }

        if (condition.op === 'ends_with') {
            return isString(actualValue) && !isNullish(expectedValue) && actualValue.endsWith(String(expectedValue))
        }

        if (condition.op === 'matches') {
            if (!isString(actualValue) || isNullish(expectedValue)) {
                return false
            }
            try {
                return new RegExp(String(expectedValue)).test(actualValue)
            } catch {
                return false
            }
        }

        const actualNumber = isNumber(actualValue) ? actualValue : Number(actualValue)
        const expectedNumber = isNumber(expectedValue) ? expectedValue : Number(expectedValue)
        if (!Number.isFinite(actualNumber) || !Number.isFinite(expectedNumber)) {
            return false
        }

        if (condition.op === 'gt') {
            return actualNumber > expectedNumber
        }
        if (condition.op === 'gte') {
            return actualNumber >= expectedNumber
        }
        if (condition.op === 'lt') {
            return actualNumber < expectedNumber
        }
        if (condition.op === 'lte') {
            return actualNumber <= expectedNumber
        }

        return false
    }

    private _shouldFireTag(tag: TagDefinition, matchedTriggerIds: Set<string>): boolean {
        return (
            tag.enabled &&
            (tag.delivery === 'browser' || tag.delivery === 'hybrid') &&
            tag.triggerIds.some((triggerId) => matchedTriggerIds.has(triggerId))
        )
    }

    private _fireTag(tag: TagDefinition, event: CaptureResult, context: TagContext, matchedTriggerIds: string[]): void {
        const action = tag.action
        if (action.type === 'server_conversion') {
            this._reportDiagnostic('skipped', tag, event, matchedTriggerIds, 'server action is not browser-executable')
            return
        }

        if (action.type === 'image') {
            this._fireImage(tag, action, event, context, matchedTriggerIds)
            return
        }

        if (action.type === 'fetch') {
            this._fireFetch(tag, action, event, context, matchedTriggerIds)
        }
    }

    private _fireImage(
        tag: TagDefinition,
        action: BrowserTagAction & { type: 'image' },
        event: CaptureResult,
        context: TagContext,
        matchedTriggerIds: string[]
    ): void {
        const ImageCtor = window?.Image
        if (!ImageCtor) {
            this._reportDiagnostic('failed', tag, event, matchedTriggerIds, 'Image is unavailable')
            return
        }

        const image = new ImageCtor()
        image.onload = () => this._reportDiagnostic('succeeded', tag, event, matchedTriggerIds)
        image.onerror = () => this._reportDiagnostic('failed', tag, event, matchedTriggerIds, 'image failed to load')
        this._reportDiagnostic('attempted', tag, event, matchedTriggerIds)
        image.src = this._resolveTemplate(action.url, context)
    }

    private _fireFetch(
        tag: TagDefinition,
        action: BrowserTagAction & { type: 'fetch' },
        event: CaptureResult,
        context: TagContext,
        matchedTriggerIds: string[]
    ): void {
        if (!window?.fetch) {
            this._reportDiagnostic('failed', tag, event, matchedTriggerIds, 'fetch is unavailable')
            return
        }

        const headers = this._resolveValue(action.headers || {}, context) as Record<string, string>
        const body = action.method === 'POST' ? this._resolveValue(action.body, context) : undefined
        this._reportDiagnostic('attempted', tag, event, matchedTriggerIds)

        window
            .fetch(this._resolveTemplate(action.url, context), {
                method: action.method,
                headers,
                body: isNullish(body) ? undefined : isString(body) ? body : JSON.stringify(body),
            })
            .then((response) => {
                this._reportDiagnostic(response.ok ? 'succeeded' : 'failed', tag, event, matchedTriggerIds, {
                    status: response.status,
                })
            })
            .catch((error) => {
                this._reportDiagnostic('failed', tag, event, matchedTriggerIds, error)
            })
    }

    private _contextForEvent(event: CaptureResult): TagContext {
        return {
            event: event.event,
            uuid: event.uuid,
            timestamp: event.timestamp,
            properties: event.properties || {},
            person: this._instance.get_property('$stored_person_properties') || {},
            groups: this._instance.get_property('$stored_group_properties') || {},
            url: location?.href,
            pathname: location?.pathname,
            search: location?.search,
            hash: location?.hash,
        }
    }

    private _getPath(source: any, path: string): any {
        return path.split('.').reduce((value, key) => (isNullish(value) ? undefined : value[key]), source)
    }

    private _resolveTemplate(template: string, context: TagContext): string {
        return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, path) => {
            const value = this._getPath(context, path)
            return isNullish(value) ? '' : String(value)
        })
    }

    private _resolveValue(value: JsonType | Record<string, string> | undefined, context: TagContext): JsonType {
        if (isString(value)) {
            return this._resolveTemplate(value, context)
        }
        if (isArray(value)) {
            return value.map((item) => this._resolveValue(item, context))
        }
        if (isObject(value)) {
            const resolved: Record<string, JsonType> = {}
            for (const [key, nestedValue] of Object.entries(value)) {
                resolved[key] = this._resolveValue(nestedValue, context)
            }
            return resolved
        }
        return value
    }

    private _markDedupeKey(key: string): boolean {
        if (this._dedupeKeys.has(key)) {
            return false
        }
        this._dedupeKeys.add(key)
        this._dedupeKeyQueue.push(key)

        if (this._dedupeKeyQueue.length > MAX_DEDUPE_KEYS) {
            const oldestKey = this._dedupeKeyQueue.shift()
            if (oldestKey) {
                this._dedupeKeys.delete(oldestKey)
            }
        }
        return true
    }

    private _publicationIdentity(config?: TagManagementConfig): string | undefined {
        if (!config?.publication) {
            return undefined
        }
        return `${config.publication.environment}:${config.publication.versionId}:${config.publication.versionNumber}`
    }

    private _reportDiagnostic(
        status: DiagnosticStatus,
        tag: TagDefinition,
        event: CaptureResult,
        matchedTriggerIds: string[],
        details?: unknown
    ): void {
        const tagConfig = this._tagConfig
        const diagnostics = tagConfig?.diagnostics
        if (!tagConfig) {
            return
        }

        if (!diagnostics?.enabled) {
            return
        }

        const sampleRate = diagnostics.sampleRate ?? 1
        if (sampleRate <= 0 || (sampleRate < 1 && Math.random() >= sampleRate)) {
            return
        }

        try {
            this._instance.capture(
                DIAGNOSTIC_EVENT,
                {
                    $tag_id: tag.id,
                    $tag_name: tag.name,
                    $tag_provider: tag.provider,
                    $tag_status: status,
                    $tag_delivery: tag.delivery,
                    $tag_event_uuid: event.uuid,
                    $tag_event_name: event.event,
                    $tag_trigger_ids: matchedTriggerIds,
                    $tag_version_id: tagConfig.publication.versionId,
                    $tag_version_number: tagConfig.publication.versionNumber,
                    $tag_environment: tagConfig.publication.environment,
                    $tag_is_preview: !!tagConfig.publication.isPreview,
                    $tag_error:
                        isString(details) || isNumber(details)
                            ? String(details)
                            : details instanceof Error
                              ? details.message
                              : undefined,
                },
                { skip_client_rate_limiting: true }
            )
        } catch (error) {
            logger.error('Error while reporting tag diagnostic', error)
        }
    }
}
