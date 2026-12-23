import type { MarkdownTextPrimitiveProps } from '@assistant-ui/react-markdown'
import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import { TextMessagePartProvider } from '@assistant-ui/react'
import { MARKDOWN_LANGUAGE_COMPONENTS, MARKDOWN_PLUGINS, MARKDOWN_REHYPE_PLUGINS, defaultComponents } from '@/components/assistant-ui/markdown-text'
import { cn } from '@/lib/utils'
import { normalizeLatexDelimiters } from '@/lib/normalize-latex-delimiters'

interface MarkdownRendererProps {
    content: string
    components?: MarkdownTextPrimitiveProps['components']
    remarkPlugins?: NonNullable<MarkdownTextPrimitiveProps['remarkPlugins']>
}

function MarkdownContent(props: MarkdownRendererProps) {
    const mergedComponents = props.components
        ? { ...defaultComponents, ...props.components }
        : defaultComponents

    return (
        <TextMessagePartProvider text={props.content}>
            <MarkdownTextPrimitive
                smooth={false}
                preprocess={normalizeLatexDelimiters}
                remarkPlugins={props.remarkPlugins ? [...MARKDOWN_PLUGINS, ...props.remarkPlugins] : MARKDOWN_PLUGINS}
                rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                components={mergedComponents}
                componentsByLanguage={MARKDOWN_LANGUAGE_COMPONENTS}
                className={cn('aui-md min-w-0 w-full max-w-full [overflow-wrap:anywhere] text-base')}
            />
        </TextMessagePartProvider>
    )
}

export function MarkdownRenderer(props: MarkdownRendererProps) {
    return <MarkdownContent {...props} />
}
