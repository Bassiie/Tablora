/** H.264 without frames that wait for later ones, up to 1080p. Only to ask the browser; the tablet tells what it really sends. */
const USUAL = 'avc1.42e029';
/** Longer than this inside the decoder is not live any more, in milliseconds. The first frame gets more time, because starting a video card takes a while. */
const BEHIND = 800;
const FIRST = 3000;
let answer;

/**
 * The ways in which this browser can show video, the best one first, or null. The browser chooses first. Some decoders keep many frames to themselves:
 * the one in software of Vivaldi, which is that of Windows, and those of some video cards. The painter then goes on to the next way.
 */
export function videoSupport() {
  answer ??= (async () => {
    if (!window.VideoDecoder) return null; // an old browser, or a page without https
    const ways = [];
    for (const hardwareAcceleration of ['no-preference', 'prefer-software']) {
      const config = { codec: USUAL, hardwareAcceleration, optimizeForLatency: true };
      if ((await VideoDecoder.isConfigSupported(config).catch(() => null))?.supported) ways.push(config);
    }
    return ways.length ? ways : null;
  })();
  return answer;
}

/** Reads numbers from the description (SPS), in which most take as many bits as they need. */
function bits(data) {
  let at = 0;
  const one = () => {
    if (at >= data.length * 8) throw new Error('the description of the video is too short');
    return (data[at >> 3] >> (7 - (at++ & 7))) & 1;
  };
  const read = (n) => { let v = 0; while (n--) v = v * 2 + one(); return v; };
  const unsigned = () => { let n = 0; while (!one()) n++; return 2 ** n - 1 + read(n); };
  const signed = () => { const v = unsigned(); return v % 2 ? (v + 1) / 2 : -v / 2; };
  return { read, unsigned, signed };
}

const DETAILED = [100, 110, 122, 244, 44, 83, 86, 118, 128]; // profiles with more in their description

/**
 * The kind of H.264 and the size, from the description (SPS) at the start of a complete image; null without one.
 * Not every decoder looks at the size itself: without it, Vivaldi showed 1280 x 720 with a green bar.
 */
export function describe(data) {
  let start = 0;
  while (!(data[start] === 0 && data[start + 1] === 0 && data[start + 2] === 1 && (data[start + 3] & 31) === 7)) if (++start + 6 >= data.length) return null;
  start += 4;
  // After two zeros, a 3 is only there to keep it from looking like the start of something else.
  const plain = [];
  for (let i = start; i < data.length && plain.length < 200; i++) if (!(data[i] === 3 && data[i - 1] === 0 && data[i - 2] === 0)) plain.push(data[i]);
  const b = bits(plain);
  const profile = b.read(8);
  b.read(16);
  b.unsigned();
  if (DETAILED.includes(profile)) {
    const colours = b.unsigned();
    if (colours === 3) b.read(1);
    b.unsigned();
    b.unsigned();
    b.read(1);
    if (b.read(1)) {
      for (let i = 0; i < (colours === 3 ? 12 : 8); i++) {
        if (!b.read(1)) continue;
        for (let j = 0, next = 8, last = 8; j < (i < 6 ? 16 : 64) && next; j++) {
          next = (last + b.signed() + 256) % 256;
          last = next || last;
        }
      }
    }
  }
  b.unsigned();
  const order = b.unsigned();
  if (order === 0) b.unsigned();
  else if (order === 1) {
    b.read(1);
    b.signed();
    b.signed();
    for (let n = b.unsigned(); n > 0; n--) b.signed();
  }
  b.unsigned();
  b.read(1);
  const codedWidth = (b.unsigned() + 1) * 16;
  const rows = b.unsigned() + 1;
  const codedHeight = rows * (b.read(1) ? 16 : 32);
  return { codec: `avc1.${plain.slice(0, 3).map((x) => x.toString(16).padStart(2, '0')).join('')}`, codedWidth, codedHeight };
}

/**
 * Draws what a tablet sends: separate JPEG images, or video (see screens.js of the server) in one of the `ways` of [videoSupport]. `seen` gets the number
 * of every frame that is drawn, `way` hears about a change between 'video' and 'images', `again` asks for a complete image to start with another decoder,
 * and `failed` hears that the video does not work.
 */
export function painter({ canvas, ways, seen, way, again, failed }) {
  let decoder = null;
  let kind = ''; // what the decoder was opened for
  let tried = 0;
  let shown = 0;
  let latest = 0; // what came last wins: an image can take longer to decode than the video that follows it
  let shows = null;
  let inside = []; // frames that went into the decoder and did not come out yet: { timestamp, at }
  let limit = FIRST;
  let timer = null;

  const paint = (source, width, height, what) => {
    const c = canvas();
    if (!c) return;
    if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
    c.getContext('2d').drawImage(source, 0, 0);
    if (shows !== what) way(shows = what);
  };
  const close = () => {
    clearTimeout(timer);
    timer = null;
    inside = [];
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = null;
  };
  /** Another decoder first, also for the next time; the video is only given up when none of them works. */
  const fail = (e) => {
    console.warn(`The video of the screen does not work (${ways[0].hardwareAcceleration})`, e);
    close();
    ways.push(ways.shift());
    if (++tried < ways.length) again();
    else failed();
  };
  const watch = () => {
    timer = null;
    if (!inside.length) return;
    const left = inside[0].at + limit - performance.now();
    if (left <= 0) fail('it does not keep up');
    else timer = setTimeout(watch, left);
  };

  function open(about) {
    close();
    kind = JSON.stringify(about);
    limit = FIRST;
    shown = 0;
    const mine = decoder = new VideoDecoder({
      output(frame) {
        if (decoder === mine) {
          inside = inside.filter((f) => f.timestamp > frame.timestamp);
          limit = BEHIND;
          if (++shown > 100) tried = 0; // it works; a hiccup later is a new problem
          paint(frame, frame.displayWidth, frame.displayHeight, 'video');
          seen(frame.timestamp);
        }
        frame.close();
      },
      error: (e) => { if (decoder === mine) fail(e); },
    });
    decoder.configure({ ...ways[0], ...about });
  }

  function video(bytes) {
    latest++;
    const data = bytes.subarray(5);
    const complete = bytes[0] === 1;
    try {
      if (complete) {
        const about = describe(data);
        if (!about) throw new Error('no description');
        if (!decoder || JSON.stringify(about) !== kind) open(about);
      }
      if (!decoder) return; // begins at the next complete image
      const timestamp = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
      inside.push({ timestamp, at: performance.now() });
      timer ??= setTimeout(watch, limit);
      decoder.decode(new EncodedVideoChunk({ type: complete ? 'key' : 'delta', timestamp, data }));
    } catch (e) {
      fail(e);
    }
  }

  async function image(bytes) {
    close();
    const mine = ++latest;
    const img = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' })).catch(() => null);
    if (img && mine === latest) paint(img, img.width, img.height, 'images');
    img?.close();
  }

  return {
    draw(buffer) {
      const bytes = new Uint8Array(buffer);
      if (bytes.length > 5 && bytes[0] < 3) { if (ways) video(bytes); } else image(bytes);
    },
    close: () => { latest++; close(); },
  };
}
