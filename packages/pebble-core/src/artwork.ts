/**
 * Album art for the Music form, drawn here. pypkjs scales only its own plain colour block to the size an app asks
 * for; any other picture goes to the app as it is. So these have one size. 64 because apps draw a picture unscaled at
 * the size that comes with it: Core Devices' Dashboard demo centres it in its tile (64 fits there on a 144x168 watch),
 * and their Complication Face demo ignores anything larger than 64.
 */
export const ARTWORK_SIZE = 64;

/** The `image` shape of the plugin API: 4 bits per pixel, even x in the high nibble; palette of GColor8 bytes; both base64. */
export interface ArtworkImage { pixels: string; palette: string; width: number; height: number }

interface Pattern {
    id: string;
    label: string;
    /** Each channel is 00, 55, AA or FF, a colour the watch has. More than two: apps take two or fewer for a one-colour glyph. */
    colors: string[];
    at(x: number, y: number): number;
}

/** Distance from the centre of the picture. */
const radius = (x: number, y: number) => Math.hypot(x - 31.5, y - 31.5);

const PATTERNS: Pattern[] = [
    { id: 'stripes', label: 'Stripes', colors: ['#FF5500', '#FFFFFF', '#000055'], at: (x, y) => Math.floor((x + y) / 8) % 3 },
    { id: 'checkerboard', label: 'Checkerboard', colors: ['#FFFFFF', '#0055AA', '#000000'], at: (x, y) => { const c = x >> 4, r = y >> 4; return (c + r) % 2 ? 1 + r % 2 : 0; } },
    {
        id: 'record', label: 'Record', colors: ['#FFAA00', '#000000', '#AAAAAA', '#FF0000', '#FFFFFF'],
        at: (x, y) => { const r = radius(x, y); return r > 29 ? 0 : r < 2.5 ? 4 : r < 10 ? 3 : [15, 20, 25].some(g => Math.abs(r - g) < 0.6) ? 2 : 1; },
    },
    {
        id: 'sunset', label: 'Sunset', colors: ['#550055', '#AA0055', '#FF5500', '#FFAA00', '#FFFFAA', '#000055'],
        at: (x, y) => y >= 44 ? ((y - 44) % 6 >= 4 && Math.abs(x - 31.5) < 20 - (y - 44) / 2 ? 4 : 5) : Math.hypot(x - 31.5, y - 43.5) < 16 ? 4 : Math.floor(y / 11),
    },
    {
        id: 'triangles', label: 'Triangles', colors: ['#00AA55', '#FFFFFF', '#005555', '#000000'],
        at: (x, y) => { const up = (x & 15) + (y & 15) < 16, odd = ((x >> 4) + (y >> 4)) % 2; return odd ? (up ? 1 : 2) : up ? 0 : 3; },
    },
];

function draw({ colors, at }: Pattern): ArtworkImage {
    const pixels = new Uint8Array(ARTWORK_SIZE * ARTWORK_SIZE / 2);
    for (let y = 0; y < ARTWORK_SIZE; y++) {
        for (let x = 0; x < ARTWORK_SIZE; x++) { pixels[(y * ARTWORK_SIZE + x) >> 1] |= at(x, y) << (x % 2 ? 0 : 4); }
    }
    // GColor8: two bits each of alpha (opaque), red, green and blue.
    const palette = colors.map(c => [1, 3, 5].reduce((byte, i) => byte << 2 | parseInt(c.slice(i, i + 2), 16) / 85, 3));
    const base64 = (bytes: Iterable<number>) => btoa(String.fromCharCode(...bytes));
    return { pixels: base64(pixels), palette: base64(palette), width: ARTWORK_SIZE, height: ARTWORK_SIZE };
}

export const ARTWORK: { id: string; label: string; image: ArtworkImage }[] = PATTERNS.map(p => ({ id: p.id, label: p.label, image: draw(p) }));

/** The pattern a picture is, if it is one of ours. */
export const artworkOf = (image: { pixels?: unknown; palette?: unknown } | undefined): string | undefined =>
    ARTWORK.find(a => a.image.pixels === image?.pixels && a.image.palette === image?.palette)?.id;
