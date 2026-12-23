import type { ToolViewProps } from '@/components/ToolCard/views/_all'
import { isObject } from '@hapi/protocol'
import { DiffView } from '@/components/DiffView'
import { HtmlPreviewButton, isHtmlPreviewable } from '@/components/HtmlPreview'
import { getInputStringAny } from '@/lib/toolInputUtils'

export function WriteView(props: ToolViewProps) {
    const input = props.block.tool.input
    if (!isObject(input)) return null

    const content = typeof input.content === 'string' ? input.content : typeof input.text === 'string' ? input.text : null
    if (content === null) return null

    const diff = <DiffView oldString="" newString={content} variant="inline" />
    if (!isHtmlPreviewable(getInputStringAny(input, ['file_path', 'path']) ?? '')) return diff

    return (
        <div className="flex flex-col items-start gap-2">
            <HtmlPreviewButton html={content} />
            <div className="w-full">{diff}</div>
        </div>
    )
}
