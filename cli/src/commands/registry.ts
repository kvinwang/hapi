import { threadCommand } from './thread'
import { authCommand } from './auth'
import { claudeCommand } from './claude'
import { codexCommand } from './codex'
import { cursorCommand } from './cursor'
import { connectCommand } from './connect'
import { runnerCommand } from './runner'
import { doctorCommand } from './doctor'
import { geminiCommand } from './gemini'
import { grokCommand } from './grok'
import { agyCommand } from './agy'
import { opencodeCommand } from './opencode'
import { piCommand } from './pi'
import { helpCommand, unknownCommand } from './help'
import { hookForwarderCommand } from './hookForwarder'
import { inviteCommand } from './invite'
import { machinesCommand, machineCommand } from './machines'
import { scpCommand } from './scp'
import { sshCommand } from './ssh'
import { sshKeyCommand } from './sshKey'
import { mcpCommand } from './mcp'
import { notifyCommand } from './notify'
import { callCommand } from './call'
import { tokenCommand } from './token'
import { hubCommand } from './hub'
import { sessionCommand } from './session'
import { uploadCommand } from './upload'
import { inspectCommand } from './inspect'
import type { CommandContext, CommandDefinition } from './types'

const COMMANDS: CommandDefinition[] = [
    authCommand,
    claudeCommand,
    connectCommand,
    codexCommand,
    cursorCommand,
    geminiCommand,
    grokCommand,
    agyCommand,
    opencodeCommand,
    piCommand,
    mcpCommand,
    hubCommand,
    { ...hubCommand, name: 'server' },
    sessionCommand,
    threadCommand,
    uploadCommand,
    inspectCommand,
    helpCommand,
    hookForwarderCommand,
    inviteCommand,
    machineCommand,
    machinesCommand,
    { ...machinesCommand, name: 'lsm' },
    scpCommand,
    { ...sessionCommand, name: 'send', run: (ctx) => sessionCommand.run({ ...ctx, commandArgs: ['send', ...ctx.commandArgs] }) },
    sshCommand,
    sshKeyCommand,
    tokenCommand,
    doctorCommand,
    runnerCommand,
    callCommand,
    notifyCommand
]

const commandMap = new Map<string, CommandDefinition>()
for (const command of COMMANDS) {
    commandMap.set(command.name, command)
}

export function resolveCommand(args: string[]): { command: CommandDefinition; context: CommandContext } {
    const subcommand = args[0]

    if (!subcommand) {
        return {
            command: helpCommand,
            context: { args, subcommand: undefined, commandArgs: [] }
        }
    }

    const command = commandMap.get(subcommand)

    if (!command) {
        return {
            command: unknownCommand,
            context: { args, subcommand, commandArgs: args }
        }
    }

    return {
        command,
        context: {
            args,
            subcommand,
            commandArgs: args.slice(1)
        }
    }
}
