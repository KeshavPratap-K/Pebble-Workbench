/** The words of the question before files and folders are deleted. No UI here, so that it can be tested. */

export interface DeletedItem { name: string; folder?: boolean }

/** Longer lists are cut, so that the question stays readable. */
const NAMED = 10;

/** With `trash` they go there, else they are gone. `unsaved` are the files with unsaved changes; `bin` is what the system calls its trash, such as `Recycle Bin`. */
export function deleteQuestion(items: readonly DeletedItem[], unsaved: readonly string[], bin: string, trash = false): { question: string; text: string[] } {
    const one = items.length === 1;
    const text: string[] = [];
    if (!one) {
        const names = items.slice(0, NAMED).map(i => i.folder ? `${i.name} (folder)` : i.name).join(', ');
        text.push(items.length > NAMED ? `${names} and ${items.length - NAMED} more` : names);
    }
    if (unsaved.length) { text.push(unsaved.length === 1 ? `${unsaved[0]} has unsaved changes.` : `${unsaved.length} files have unsaved changes.`); }
    const permanently = trash ? '' : ' permanently';
    if (trash) {
        text.push(`You can restore ${one ? 'it' : 'them'} from the ${bin}.`);
    } else {
        const folders = items.filter(i => i.folder).length;
        const what = !folders ? one ? 'It is' : 'They are'
            : one ? 'The folder and everything in it are' : `They and everything in the ${folders === 1 ? 'folder' : 'folders'} are`;
        text.push(`${what} deleted permanently and can't be restored from the ${bin}.`);
    }
    return { question: one ? `Delete ${items[0].name}${permanently}?` : `Delete ${items.length} items${permanently}?`, text };
}
