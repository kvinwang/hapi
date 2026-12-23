const HOSTED_FILE_URL = /^https?:\/\/[^/]+(\/api\/files\/[\da-f-]{36}\/[\da-f-]{36}(?:\.\w{1,10})?)$/i

/** Drops the domain from links to `hapi upload` files, so old messages keep working after the hub moves. */
export function localizeHostedFileUrl(url: string | undefined): string | undefined {
    return url?.replace(HOSTED_FILE_URL, '$1')
}
