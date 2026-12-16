import { injectable } from '@theia/core/shared/inversify';
import { LanguageGrammarDefinitionContribution, TextmateRegistry } from '@theia/monaco/lib/browser/textmate';
import * as monaco from '@theia/monaco-editor-core';

const string = (quote: string, scope: string) => ({
    name: `string.quoted.${scope}`, begin: quote, end: quote, patterns: [{ name: 'constant.character.escape', match: '\\\\.' }],
});

/**
 * Waf's lock file (`.lock-waf_linux_build`, written by `pebble build`) and its ConfigSet format: one
 * `name = <literal>` per line. It is generated data, so it gets its own language and not Python.
 */
const WAF_LOCK = {
    scopeName: 'source.waf-lock',
    patterns: [
        { match: '^\\s*([A-Za-z_]\\w*)\\s*(=)', captures: { 1: { name: 'support.type.property-name' }, 2: { name: 'keyword.operator.assignment' } } },
        { name: 'comment.line.number-sign', match: '^\\s*#.*$' },
        string("'", 'single'), string('"', 'double'),
        { name: 'constant.language', match: '\\b(True|False|None)\\b' },
        { name: 'constant.numeric', match: '\\b\\d+(\\.\\d+)?\\b' },
    ],
};

/** CMake basics. VS Code has no built-in CMake grammar, and the published extension is 8 MB and starts `cmake`. */
const CMAKE = {
    scopeName: 'source.cmake',
    patterns: [
        { name: 'comment.block', begin: '#\\[(=*)\\[', end: '\\]\\1\\]' },
        { name: 'comment.line.number-sign', match: '#.*$' },
        { name: 'string.quoted.other', begin: '\\[(=*)\\[', end: '\\]\\1\\]' },
        { name: 'string.quoted.double', begin: '"', end: '"', patterns: [{ name: 'constant.character.escape', match: '\\\\.' }, { include: '#variable' }] },
        { include: '#variable' },
        { name: 'keyword.control', match: '(?i)\\b(if|elseif|else|endif|foreach|endforeach|while|endwhile|break|continue|return|function|endfunction|macro|endmacro|include|block|endblock)\\b(?=\\s*\\()' },
        { name: 'entity.name.function support.function', match: '\\b[A-Za-z_]\\w*(?=\\s*\\()' },
        { name: 'constant.language', match: '\\b(ON|OFF|TRUE|FALSE|YES|NO|PUBLIC|PRIVATE|INTERFACE|REQUIRED|VERSION|STATIC|SHARED|CACHE|FORCE)\\b' },
        { name: 'keyword.operator', match: '\\b(AND|OR|NOT|EQUAL|LESS|GREATER|STREQUAL|MATCHES|DEFINED|EXISTS|IN_LIST|VERSION_LESS|VERSION_GREATER|VERSION_EQUAL)\\b' },
        { name: 'constant.numeric', match: '\\b\\d+(\\.\\d+)*\\b' },
    ],
    repository: { variable: { name: 'variable.other', match: '\\$(ENV|CACHE)?\\{[^}]*\\}' } },
};

/**
 * The languages that the bundled VS Code extensions (theiaPlugins in apps/desktop/package.json) do not
 * cover. `files.associations` and "Change Language Mode" keep working over these registrations.
 */
@injectable()
export class PebbleLanguages implements LanguageGrammarDefinitionContribution {
    registerTextmateLanguage(registry: TextmateRegistry): void {
        const brackets: monaco.languages.CharacterPair[] = [['{', '}'], ['[', ']'], ['(', ')']];
        const pairs = [...brackets.map(([open, close]) => ({ open, close })), { open: '"', close: '"' }];
        const add = (language: monaco.languages.ILanguageExtensionPoint, grammar: { scopeName: string }) => {
            monaco.languages.register(language);
            monaco.languages.setLanguageConfiguration(language.id, { brackets, comments: { lineComment: '#' }, autoClosingPairs: pairs, surroundingPairs: pairs });
            registry.registerTextmateGrammarScope(grammar.scopeName, { getGrammarDefinition: async () => ({ format: 'json', content: grammar }) });
            registry.mapLanguageIdToTextmateGrammar(language.id, grammar.scopeName);
        };
        add({ id: 'waf-lock', aliases: ['Waf Lock File'], filenamePatterns: ['.lock-waf*'] }, WAF_LOCK);
        add({ id: 'cmake', aliases: ['CMake'], extensions: ['.cmake'], filenames: ['CMakeLists.txt'] }, CMAKE);
    }
}
