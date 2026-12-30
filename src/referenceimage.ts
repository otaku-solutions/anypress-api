// Reading a picture as a reference (docs/references.md): a screenshot of a site someone likes, a phone photo of a
// flyer, a menu or a shop front. Firecrawl reads only the words in a picture and its brand reader needs a web page, so
// pictures go to Claude (the official Anthropic SDK), which sees the layout: the sections top to bottom with their
// words, the colours and the kind of type. Colours from a picture are estimates (a photo's light and the screen it was
// taken from shift them), and the bundle says so.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { emptyDesign, UnreadableReference, type ReferenceBundle } from './referencesite.ts';

/** The pictures Claude reads: JPEG, PNG, GIF (its first frame) and WebP. */
export const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};
type ImageType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

/** What a picture really is, from its first bytes: a declared type or file name is not proof. */
function sniffImage(data: Buffer): ImageType | null {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (data.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** Picture formats people send that can't be read, with what to send instead. */
export const UNREADABLE_IMAGES: Record<string, string> = {
  heic: 'iPhone photos (HEIC) can\'t be read yet. Send it as a JPEG: on the iPhone, take a screenshot of the photo, or set Settings > Camera > Formats to Most Compatible.',
  heif: 'HEIF photos can\'t be read yet. Send the photo as a JPEG or PNG.',
  svg: 'SVG files can\'t be read as a picture. Send a PNG or JPEG of it.',
  avif: 'AVIF pictures can\'t be read yet. Send a PNG, JPEG or WebP.',
  tif: 'TIFF pictures can\'t be read yet. Send a PNG or JPEG.',
  tiff: 'TIFF pictures can\'t be read yet. Send a PNG or JPEG.',
};

/** The Claude calls a picture read makes; tests replace them. */
export type ImageReader = { beta: { messages: Pick<Anthropic['beta']['messages'], 'parse'> } };

export function imageReader(apiKey: string): ImageReader {
  return new Anthropic({ apiKey });
}

const ROLES = ['primary', 'secondary', 'accent', 'background', 'surface', 'text', 'muted'] as const;
const TYPE_STYLES = ['sans-serif', 'serif', 'slab', 'script', 'display', 'monospace'] as const;

const PictureRead = z.object({
  what: z.string().describe('What the picture is, in a few words: "a website home page", "a restaurant menu", "a shop flyer"'),
  title: z.string().nullable().describe('The business or page name the picture shows, or null'),
  colorScheme: z.enum(['light', 'dark']),
  colors: z
    .array(z.object({ role: z.enum(ROLES), hex: z.string().describe('#rrggbb') }))
    .describe('The main colours, each once, by the role it plays; best estimates from the pixels'),
  headingType: z.object({ style: z.enum(TYPE_STYLES), looksLike: z.string().nullable().describe('A font it looks like, or null') }),
  bodyType: z.object({ style: z.enum(TYPE_STYLES), looksLike: z.string().nullable() }),
  corners: z.enum(['square', 'slightly rounded', 'rounded', 'pill']).describe('How round buttons and cards are'),
  sections: z
    .array(
      z.object({
        name: z.string().describe('What the section is: Header, Hero, Services, Testimonials, Price list, Footer...'),
        layout: z.string().describe('How it is laid out, in one sentence: columns, picture side, cards, background'),
        text: z.array(z.string()).describe('Its words, in reading order, as written'),
      }),
    )
    .describe('Every section, top to bottom'),
});
type PictureRead = z.infer<typeof PictureRead>;

const PROMPT =
  'This picture is a reference for a new website: a screenshot of a site, a photo of a flyer, a menu, a sign or ' +
  'similar. Read it so a web designer can rebuild its look. List every section from top to bottom with its layout and ' +
  'its words exactly as written (leave out words you cannot read; never invent any). Give the main colours by role as ' +
  '#rrggbb, judged from the pixels, allowing for photo lighting. Describe the heading and body type. If it is a photo ' +
  'of a printed piece, describe the piece, not the room around it.';

const RADIUS: Record<PictureRead['corners'], string> = { square: '0px', 'slightly rounded': '4px', rounded: '12px', pill: '9999px' };
const HEX = /^#[0-9a-f]{6}$/i;

/** Claude takes a picture of up to 10 MB once base64-encoded (platform.claude.com/docs/en/build-with-claude/vision), which is 7.5 MB of file. */
export const MAX_PICTURE = 7_500_000;

/** Reads one picture into a bundle with one page: its sections, its words and estimated colours and type. */
export async function readImage(source: string, picture: { data: Buffer }, reader: ImageReader, model: string): Promise<ReferenceBundle> {
  const type = sniffImage(picture.data);
  if (!type) throw new UnreadableReference('That file is not a PNG, JPEG, WebP or GIF picture. iPhone photos (HEIC) need to be sent as a JPEG.');
  let read: PictureRead;
  try {
    const message = await reader.beta.messages.parse({
      model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      // If the model declines, the API answers with its usual fallback model in the same call.
      fallbacks: 'default',
      output_config: { effort: 'medium', format: betaZodOutputFormat(PictureRead) },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: type, data: picture.data.toString('base64') } },
            { type: 'text', text: PROMPT },
          ],
        },
      ],
    });
    if (message.stop_reason !== 'end_turn' || !message.parsed_output) throw new UnreadableReference(`The picture couldn't be read (${message.stop_reason ?? 'no answer'}). Try a clearer or smaller picture.`);
    read = message.parsed_output;
  } catch (err) {
    if (err instanceof UnreadableReference) throw err;
    if (err instanceof Anthropic.BadRequestError) throw new UnreadableReference(`The picture couldn't be read: ${err.message}`);
    // parse() throws a plain AnthropicError when the answer isn't the requested JSON (a refusal in words, or cut off).
    if (err instanceof Anthropic.AnthropicError && !(err instanceof Anthropic.APIError)) throw new UnreadableReference("The picture couldn't be read. Try a clearer or smaller picture.");
    throw err;
  }
  return pictureBundle(source, read);
}

function pictureBundle(source: string, read: PictureRead): ReferenceBundle {
  const colors: Record<string, string> = {};
  for (const c of read.colors) if (HEX.test(c.hex) && !colors[c.role]) colors[c.role] = c.hex.toUpperCase();
  const font = (t: PictureRead['headingType']) => t.looksLike?.trim() || t.style;
  // The text is only the words the picture shows; section names and layouts are the reader's own, so they stay in sections.
  const sections = read.sections.map((s) => ({ name: s.name, layout: s.layout, text: s.text }));
  const text = read.sections.flatMap((s) => s.text).join('\n\n');
  return {
    kind: 'image',
    source,
    title: read.title,
    platform: null,
    design: {
      ...emptyDesign(),
      colors,
      fonts: { heading: font(read.headingType), body: font(read.bodyType), all: [...new Set([font(read.headingType), font(read.bodyType)])] },
      radius: RADIUS[read.corners],
      colorScheme: read.colorScheme,
    },
    pages: [{ url: source, title: read.title ?? read.what, text, sections, screenshot: null, mobileScreenshot: null, images: [], links: [], seo: null }],
    items: [],
    products: [],
    collections: [],
    coverage: null,
    verification: {},
    notes: [
      `A picture (${read.what}): sections lists each part top to bottom with its layout and words. The picture itself isn't kept: compare the store with the picture you were given.`,
      'Colours, fonts and corners are estimates from the picture, not exact values: snap them to the nearest theme colour, font and radius slugs.',
      "Someone else's design: take its layout and style, and write the store's own text unless the picture is the customer's own.",
    ],
  };
}
