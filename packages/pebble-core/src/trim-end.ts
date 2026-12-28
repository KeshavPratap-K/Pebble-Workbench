/** `text` without the characters of `chars` at its end. A pattern such as /\/+$/ takes quadratic time on many of them in the middle. */
export function trimEndOf(text: string, chars: string): string {
    let end = text.length;
    while (end > 0 && chars.includes(text[end - 1])) { end--; }
    return text.slice(0, end);
}
