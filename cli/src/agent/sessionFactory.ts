import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { ApiClient } from '@/api/api'
import { acquireSessionLock } from './sessionLock'
import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentState, MachineMetadata, Metadata, Session } from '@/api/types'
import { notifyRunnerSessionStarted } from '@/runner/controlClient'
import { readSettings } from '@/persistence'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import { runtimePath } from '@/projectPath'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { readWorktreeEnv } from '@/utils/worktreeEnv'
import { readCachedClaudeModels } from '@/claude/detectModels'
import { readCachedCodexModels } from '@/codex/detectModels'
import packageJson from '../../package.json'

export type SessionStartedBy = 'runner' | 'terminal'

export type SessionBootstrapOptions = {
    flavor: string
    startedBy?: SessionStartedBy
    workingDirectory?: string
    tag?: string
    parentSessionId?: string | null
    agentState?: AgentState | null
}

export type SessionBootstrapResult = {
    api: ApiClient
    session: ApiSessionClient
    sessionInfo: Session
    metadata: Metadata
    machineId: string
    startedBy: SessionStartedBy
    workingDirectory: string
}

export function buildMachineMetadata(): MachineMetadata {
    const displayName = process.env.HAPI_MACHINE_NAME?.trim()
        || readMachineNameFromSettings()
    // The hub replaces machine metadata wholesale on getOrCreateMachine, so the
    // detected model lists must be included in every metadata payload —
    // they are read from on-disk caches populated by the runner's startup probes.
    const cachedModels = readCachedClaudeModels()
    const cachedCodexModels = readCachedCodexModels()
    return {
        host: process.env.HAPI_HOSTNAME || os.hostname(),
        platform: os.platform(),
        happyCliVersion: `hapi/${packageJson.version}`,
        ...(displayName ? { displayName } : {}),
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir: runtimePath(),
        ...(cachedModels ? {
            claudeModels: cachedModels.models,
            claudeModelsDetectedAt: cachedModels.detectedAt
        } : {}),
        ...(cachedCodexModels ? {
            codexModels: cachedCodexModels.models,
            codexModelsDetectedAt: cachedCodexModels.detectedAt
        } : {})
    }
}

function readMachineNameFromSettings(): string | undefined {
    try {
        const fs = require('node:fs')
        const content = fs.readFileSync(configuration.settingsFile, 'utf8')
        const settings = JSON.parse(content)
        return typeof settings.machineName === 'string' ? settings.machineName.trim() || undefined : undefined
    } catch {
        return undefined
    }
}

export function buildSessionMetadata(options: {
    flavor: string
    startedBy: SessionStartedBy
    workingDirectory: string
    machineId: string
    now?: number
}): Metadata {
    const happyLibDir = runtimePath()
    const worktreeInfo = readWorktreeEnv()
    const now = options.now ?? Date.now()

    return {
        path: options.workingDirectory,
        host: process.env.HAPI_HOSTNAME || os.hostname(),
        version: packageJson.version,
        os: os.platform(),
        machineId: options.machineId,
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir,
        happyToolsDir: resolve(happyLibDir, 'tools', 'unpacked'),
        startedFromRunner: options.startedBy === 'runner',
        hostPid: process.pid,
        startedBy: options.startedBy,
        lifecycleState: 'running',
        lifecycleStateSince: now,
        flavor: options.flavor,
        worktree: worktreeInfo ?? undefined
    }
}

async function getMachineIdOrExit(): Promise<string> {
    const settings = await readSettings()
    const machineId = settings?.machineId
    if (!machineId) {
        console.error(`[START] No machine ID found in settings, which is unexpected since authAndSetupMachineIfNeeded should have created it. Please report this issue on ${packageJson.bugs}`)
        process.exit(1)
    }
    logger.debug(`Using machineId: ${machineId}`)
    return machineId
}

async function reportSessionStarted(sessionId: string, metadata: Metadata): Promise<void> {
    try {
        logger.debug(`[START] Reporting session ${sessionId} to runner`)
        const result = await notifyRunnerSessionStarted(sessionId, metadata)
        if (result?.error) {
            logger.debug(`[START] Failed to report to runner (may not be running):`, result.error)
        } else {
            logger.debug(`[START] Reported session ${sessionId} to runner`)
        }
    } catch (error) {
        logger.debug('[START] Failed to report to runner (may not be running):', error)
    }
}

export async function bootstrapSession(options: SessionBootstrapOptions): Promise<SessionBootstrapResult> {
    const workingDirectory = options.workingDirectory ?? getInvokedCwd()
    const startedBy = options.startedBy ?? 'terminal'
    const sessionTag = options.tag ?? process.env.HAPI_SESSION_TAG ?? randomUUID()
    const agentState = options.agentState === undefined ? {} : options.agentState

    const api = await ApiClient.create()

    const machineId = await getMachineIdOrExit()
    await api.getOrCreateMachine({
        machineId,
        metadata: buildMachineMetadata()
    })

    const metadata = buildSessionMetadata({
        flavor: options.flavor,
        startedBy,
        workingDirectory,
        machineId
    })

    const sessionInfo = await api.getOrCreateSession({
        tag: sessionTag,
        metadata,
        state: agentState,
        parentSessionId: options.parentSessionId ?? process.env.HAPI_PARENT_SESSION_ID ?? null
    })

    // Inherited by every agent child process so `hapi` subcommands resolve this session.
    process.env.HAPI_SESSION_ID = sessionInfo.id

    const release = await acquireSessionLock(configuration.happyHomeDir, sessionInfo.id)
    try {
        const session = api.sessionSyncClient(sessionInfo)

        // Runner-spawned sessions can already exist as placeholders (matched by
        // HAPI_SESSION_TAG). getOrCreateSession then returns that placeholder
        // instead of applying this process's authoritative agent metadata.
        session.updateMetadata((current) => ({ ...current, ...metadata }))

        await reportSessionStarted(sessionInfo.id, metadata)

        return {
            api,
            session,
            sessionInfo,
            metadata,
            machineId,
            startedBy,
            workingDirectory
        }
    } catch (error) {
        await release()
        throw error
    }
}
