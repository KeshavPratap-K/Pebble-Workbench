/**
 * Query parameter of a window's URL: a file given on the command line (Explorer's "Open in Pebble
 * Workbench" on a file). The main process opens the file's folder as the workspace and sets it; the
 * window opens the file in the editor once and then removes the parameter, so a reload does not.
 */
export const OPEN_FILE_QUERY = 'pebbleOpenFile';
