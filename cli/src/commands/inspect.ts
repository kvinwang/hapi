import { readFile } from 'node:fs/promises'
import chalk from 'chalk'
import { ApiClient } from '@/api/api'
import { initializeToken } from '@/ui/tokenInit'
import type { CommandDefinition } from './types'

function printUsage(): void {
    console.log('Usage:')
    console.log('  hapi inspect [--timeout <ms>] <script>')
    console.log('  hapi inspect [--timeout <ms>] --file <path>')
    console.log('')
    console.log('Runs the script (an async function body; `return` the result) in every open web app')
    console.log('of your namespace and prints each client\'s answer as JSON.')
}

async function runInspect(args: string[]): Promise<void> {
    let timeoutMs = 5_000
    let script: string | undefined
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]
        if (arg === '--timeout') {
            timeoutMs = Number(args[++i])
            if (!Number.isInteger(timeoutMs)) throw new Error('--timeout must be an integer (ms)')
        } else if (arg === '--file') {
            script = await readFile(args[++i] ?? '', 'utf8')
        } else if (script === undefined) {
            script = arg
        } else {
            throw new Error(`Unexpected argument: ${arg}`)
        }
    }
    if (!script) throw new Error('Missing script')

    await initializeToken()
    const api = await ApiClient.create()
    console.log(JSON.stringify(await api.inspectWebClients(script, timeoutMs), null, 2))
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
