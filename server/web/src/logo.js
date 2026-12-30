import { t } from './i18n.js';

/** Twice the size at which it is shown, for sharp screens. */
const WIDTH = 640, HEIGHT = 160;
/** What the server accepts, see settings.js there. */
const MAX = 200_000;

/** Turns an image, also an SVG, into a small PNG as a data URL. What is not an image is refused. */
export async function toLogo(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => { throw new Error(t('This image cannot be used')); });
    // An SVG does not always have a size of its own.
    const [w, h] = [image.naturalWidth || WIDTH, image.naturalHeight || HEIGHT];
    const vector = file.type === 'image/svg+xml';
    for (let scale = Math.min(WIDTH / w, HEIGHT / h, vector ? Infinity : 1); ; scale *= 0.7) {
      const canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) });
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL('image/png');
      if (data.length <= MAX) return data;
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}
