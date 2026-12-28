// A POSIX root can follow Chinese text with no space or punctuation.
// Also recognize deep instrument trees without treating mg/kg or mol/L as paths.
const rooted = /\/(?:(?:Users|home|mnt|Volumes|media|srv|data|private|storage|tmp|var|opt|root|sdcard|run|usr|etc)\/|(?:[\p{L}\p{N}_.-]+\/){2}[\p{L}\p{N}_.-])/iu
// Relative instrument paths include vendor sequences like sample/1/fid.
// Keep common ratios and electrochemical references with slashes usable.
const relative = /(?:^|(?<=[^\p{L}\p{N}_.-]))(?:[\p{L}\p{N}_.-]+\/)+(?:fid|acqus|acqu2s|ser|[\p{L}\p{N}_.-]+\.(?:raw|jdx|dx|csv|tsv|dat|txt|xlsx?|png|jpe?g|pdf))(?![A-Za-z0-9_.-])/iu
const path = new RegExp('(?:' + rooted.source + '|' + relative.source + ')', 'iu')
export const containsMethodPath = (text: string) => path.test(text.normalize('NFKC'))
export const methodPaths = new RegExp(path.source + String.raw`[^\s"'<>|）)】，,;；]*`, 'giu')
