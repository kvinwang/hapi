import { DEFAULT_FAVORITE_LIST_ID } from '@hapi/protocol'
import type { FavoriteList } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'

export function FavoriteListSelector(props: {
    lists: FavoriteList[]
    selected: string[]
    isDisabled: boolean
    onChange: (selected: string[]) => void
}) {
    const { t } = useTranslation()
    const options = [
        { id: DEFAULT_FAVORITE_LIST_ID, name: t('sessions.list.default') },
        { id: 'favorites', name: t('sessions.list.favorites') },
        ...props.lists
    ]

    return (
        <div role="group" aria-label={t('sessions.list.title')} className="flex flex-col gap-1.5 px-3 py-3">
            <span className="text-xs font-medium text-[var(--app-hint)]">
                {t('sessions.list.title')}
            </span>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
                {options.map((list) => (
                    <label key={list.id} className="flex min-w-0 cursor-pointer items-center gap-2 text-sm">
                        <input
                            type="checkbox"
                            checked={props.selected.includes(list.id)}
                            onChange={(e) => props.onChange(e.target.checked
                                ? [...props.selected, list.id]
                                : props.selected.filter((id) => id !== list.id))}
                            disabled={props.isDisabled}
                            className="accent-[var(--app-link)]"
                        />
                        <span className="min-w-0 break-words">{list.name}</span>
                    </label>
                ))}
            </div>
        </div>
    )
}
