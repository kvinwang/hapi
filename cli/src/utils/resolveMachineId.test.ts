import { describe, expect, it } from 'vitest'
import type { Machine } from '@/api/types'
import { matchMachines } from './resolveMachineId'

function machine(id: string, active: boolean, anonymous = false): Machine {
    return { id, active, anonymous, metadata: { host: 'box' } } as Machine
}

function matchIds(...machines: Machine[]): string[] {
    return matchMachines(machines, 'box').map(m => m.id)
}

describe('matchMachines', () => {
    it('picks the only online machine among duplicates', () => {
        expect(matchIds(machine('a', false), machine('b', true), machine('c', false))).toEqual(['b'])
    })

    it('stays ambiguous when several or none are online', () => {
        expect(matchIds(machine('a', true), machine('b', true), machine('c', false))).toEqual(['a', 'b'])
        expect(matchIds(machine('a', false), machine('b', false))).toEqual(['a', 'b'])
    })

    it('never lets an online anonymous machine shadow an offline authenticated one', () => {
        expect(matchIds(machine('a', false), machine('b', true, true))).toEqual(['a'])
    })
})
