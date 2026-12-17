import { readFile } from 'node:fs/promises'
import chalk from 'chalk'
import { ApiClient } from '@/api/api'
import { initializeToken } from '@/ui/tokenInit'
import type { CommandDefinition } from './types'

function printUsage(): void {
    console.log('Usage:')
    console.log('  hapi inspect --list')
    console.log('  hapi inspect [--client <id>]... [--session <id>] [--timeout <ms>] <script> | --file <path>')
    console.log('')
    console.log('Runs the script (an async function body; `return` the result) in your open web apps and')
    console.log('prints each answer as JSON. Without --client/--session every open web app runs it.')
    console.log('')
    console.log('Options:')
    console.log('  --list            List open web apps (client id, viewed session, visibility, user agent)')
    console.log('  --client <id>     Only this client (id prefix; repeatable)')
    console.log('  --session <id>    Only clients viewing this session')
    console.log('  --timeout <ms>    How long to wait for answers (default: 5000)')
}

async function runInspect(args: string[]): Promise<void> {
    let list = false
    let timeoutMs = 5_000
    let script: string | undefined
    let sessionId: string | undefined
    const clientIds: string[] = []
    const value = (i: number) => {
        const next = args[i]
        if (!next) throw new Error(`Missing value for ${args[i - 1]}`)
        return next
    }
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]
        if (arg === '--list') list = true
        else if (arg === '--client') clientIds.push(value(++i))
        else if (arg === '--session') sessionId = value(++i)
        else if (arg === '--file') script = await readFile(value(++i), 'utf8')
        else if (arg === '--timeout') {
            timeoutMs = Number(value(++i))
            if (!Number.isInteger(timeoutMs)) throw new Error('--timeout must be an integer (ms)')
        } else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`)
        else if (script === undefined) script = arg
        else throw new Error(`Unexpected argument: ${arg}`)
    }
    if (!list && !script) throw new Error('Missing script')

    await initializeToken()
    const api = await ApiClient.create()
    const result = list
        ? await api.listInspectClients()
        : await api.inspectWebClients({ script: script!, timeoutMs, clientIds: clientIds.length ? clientIds : undefined, sessionId })
    console.log(JSON.stringify(result, null, 2))
}

export const inspectCommand: CommandDefinition = {
    name: 'inspect',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await runInspect(commandArgs)
        } catch (error) {
            console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error')
            printUsage()
            process.exit(1)
        }
    }
}
