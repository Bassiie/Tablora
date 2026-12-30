/** H.264 without frames that wait for later ones, up to 1080p. Only to ask the browser; the tablet tells what it really sends. */
const USUAL = 'avc1.42e029';
let answer;

/**
 * How this browser can show video, or null. Decoding in software comes first: at this size it is easy for a computer,
 * and unlike some video cards it shows every frame at once.
 */
export function videoSupport() {
  answer ??= (async () => {
    if (!window.VideoDecoder) return null; // an old browser, or a page without https
    for (const hardwareAcceleration of ['prefer-software', 'no-preference']) {
      const config = { codec: USUAL, hardwareAcceleration, optimizeForLatency: true };
      if ((await VideoDecoder.isConfigSupported(config).catch(() => null))?.supported) return config;
    }
    return null;
  })();
  return answer;
}

/** The kind of H.264, from the description (SPS) at the start of a complete image. */
function codecOf(data) {
  for (let i = 0; i + 6 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && (data[i + 3] & 31) === 7) {
      return `avc1.${[...data.subarray(i + 4, i + 7)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    }
  }
  return null;
}

/**
 * Draws what a tablet sends: separate JPEG images, or video (see screens.js of the server). `seen` gets the number of every frame that is drawn,
 * `way` hears about a change between 'video' and 'images', and `failed` that the video does not work.
 */
export function painter({ canvas, config, seen, way, failed }) {
  let decoder = null;
  let codec = null;
  let latest = 0; // what came last wins: an image can take longer to decode than the video that follows it
  let shows = null;
  let started = null; // timer until the first frame

  const paint = (source, width, height, kind) => {
    const c = canvas();
    if (!c) return;
    if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
    c.getContext('2d').drawImage(source, 0, 0);
    if (shows !== kind) way(shows = kind);
  };
  const close = () => {
    clearTimeout(started);
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = codec = null;
  };
  const fail = (e) => {
    console.warn('The video of the screen does not work', e);
    close();
    failed();
  };

  function open(kind) {
    close();
    codec = kind;
    const mine = decoder = new VideoDecoder({
      output(frame) {
        if (decoder === mine) {
          clearTimeout(started);
          paint(frame, frame.displayWidth, frame.displayHeight, 'video');
          seen(frame.timestamp);
        }
        frame.close();
      },
      error: (e) => { if (decoder === mine) fail(e); },
    });
    decoder.configure({ ...config, codec });
    started = setTimeout(() => fail('nothing was decoded'), 5000);
  }

  function video(bytes) {
    latest++;
    const data = bytes.subarray(5);
    const complete = bytes[0] === 1;
    try {
      if (complete) {
        const kind = codecOf(data);
        if (!kind) throw new Error('no description');
        if (!decoder || kind !== codec) open(kind);
      }
      if (!decoder) return; // begins at the next complete image
      const timestamp = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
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
      if (bytes.length > 5 && bytes[0] < 3) { if (config) video(bytes); } else image(bytes);
    },
    close: () => { latest++; close(); },
  };
}
