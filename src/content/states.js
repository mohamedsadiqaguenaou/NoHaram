// Per-element state lives in this attribute so a single stylesheet does all the blurring.
export const ATTR = 'data-nh';
export const PENDING = 'p'; // waiting to be scanned (blurred when "blur while scanning" is on)
export const BLOCKED = 'b'; // blurred
export const CLEAN = 'c';
export const SKIPPED = 's'; // icon, SVG, tiny placeholder...
export const REVEALED = 'r'; // user chose "Show this image"
export const FAILED = 'e'; // could not be downloaded/decoded (blurred when "fail closed" is on)
export const EXPLICIT = 'x'; // a video whose frames show nudity: blurred heavily while they do
// Set on images a previous copy of this script had blurred: they stay blurred until re-checked.
export const HOLD = 'data-nh-hold';
