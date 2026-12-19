# ADR-0029: X posts are previewed through oEmbed; a blank preview is no preview

Status: accepted (2026-12-20). Amends [ADR-0013](0013-cli-previews.md).

## Context

In December 2026, links to X posts got a preview whose title was "X", with no description
and no image. Nothing here had changed. X's post pages now carry Open Graph tags only for client
names it recognises (other companies' crawlers). The Worker's fetch, which names itself
`link-preview`, gets a 15 KB shell with `<title>X</title>`. That shell was stored as if it were
a preview, and because the note then had one, neither the app nor `jot previews` tried again.

X documents an oEmbed endpoint, `https://publish.x.com/oembed`, that answers without a login:
JSON with the author's name and address, and the post's text as embed markup. It has no image.

## Options

1. **Send a recognised crawler's user agent.** Gets the tags and the image today. It tells X the
   request comes from another company, and it breaks whenever X checks more than the name. No.
2. **oEmbed for the text, then the page for the image.** The page gives an honest client no
   image, so the second request would cost time and tell X the same thing twice for nothing.
3. **oEmbed only.** Chosen.

## Decision

- **A link to an X post is previewed from the oEmbed endpoint.** That is a URL on `x.com` or
  `twitter.com` (also `www.` and `mobile.`) whose path is `/<name>/status/<id>`, or
  `/i/web/status/<id>`. The title is `Name (@handle) on X`, as X's own tags had it. The
  description is the post's text: the first paragraph of the markup, tags removed, entities
  decoded. Titles and descriptions keep their existing length limits. There is no image.
- **The request to the endpoint goes through the same guard as any other**: host check, each
  redirect re-checked (at most 3), the shared 6 second limit, and a 64 KB size limit. The Worker
  still names itself honestly.
- **Only the post's plain address is sent**: `https://x.com/<name>/status/<id>`. The query
  string of the saved link, which can hold a share token that names the account that shared it,
  stays out of every request. The preview's `url` is the link as it was saved.
- **If oEmbed fails for any reason, the page is fetched as before**, by that plain address. That
  gives nothing today, and will work again if X brings the tags back.
- **A blank preview is no preview.** `isBlankPreview` in `@jot/core`: no description, no image,
  and a title that is missing or only names the site (the site name, the host, or a label of the
  host other than its last: "X" for `x.com`). `fetchPreviews` leaves such a result out, so nothing is stored and the
  app still offers "Fetch preview". The Worker keeps returning what it found; the client decides
  what is worth storing, as it already did for a result with no title.
- **`jot previews` treats a stored blank preview as missing** and fetches that note again,
  without `--refresh`. If the note then has nothing better and all it had was blank, the blank
  preview is removed. `--refresh` is unchanged: it re-fetches everything, and would replace an
  older X preview that has an image with one that has none.

## Consequences

Previews of X posts have text and no thumbnail. Posts the endpoint won't answer for (deleted or
protected ones, for example) get no preview. Other pages on X (profiles, searches) are fetched as before and
today come back blank, so they get none either.

For an X post the Worker contacts `publish.x.com`, not the page's own host. X learns the same
thing either way, that this Worker asked about that post, and a little less than before: not the
link's query string. No other party is involved.

A site whose page says only its own name gets no preview card where it used to get one with
that name on it. Like any link with no metadata (ADR-0013), it is tried again on each
`jot previews` run.

If X changes or withdraws the endpoint, X links go back to having no preview. They no longer get
a wrong one.
