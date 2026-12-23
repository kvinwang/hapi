import { describe, expect, it } from 'vitest'
import { localizeHostedFileUrl } from './hosted-file-url'

const path = '/api/files/bba230be-ce4d-4f3d-8543-2f554d9f0bb9/13787634-0ffd-4f5a-85c2-42429fa8cb81.png'

describe('localizeHostedFileUrl', () => {
    it('drops any domain from hosted file URLs', () => {
        expect(localizeHostedFileUrl(`https://old.example.com${path}`)).toBe(path)
        expect(localizeHostedFileUrl(path)).toBe(path)
    })

    it('leaves other URLs alone', () => {
        for (const url of ['https://example.com/api/files/readme.png', `https://example.com/proxy${path}`]) {
            expect(localizeHostedFileUrl(url)).toBe(url)
        }
    })
})
