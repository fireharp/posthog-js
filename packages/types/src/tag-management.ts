import type { JsonType } from './common'

export type TagManagementConfig = {
    version: 1
    publication: TagManagementPublication
    triggers: TagTrigger[]
    tags: TagDefinition[]
    diagnostics?: { enabled: boolean; sampleRate?: number }
}

export type TagManagementPublication = {
    versionId: string
    versionNumber: number
    environment: 'live' | 'preview' | string
    publishedAt?: string
    isPreview?: boolean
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

export type BrowserTagAction =
    | { type: 'image'; url: string }
    | { type: 'fetch'; url: string; method: 'GET' | 'POST'; headers?: Record<string, string>; body?: JsonType }

export type ServerTagAction = {
    type: 'server_conversion'
    destination: string
    payloadMapping: Record<string, string>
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
