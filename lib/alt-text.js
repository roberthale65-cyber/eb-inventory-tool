// Alt text for product photos and videos. Google Images and Pinterest read alt text, and the
// product titles are already written as search phrases ("Navy Blue Poinsettia Christmas Wreath
// with Gold Ornaments"), so the title is the alt text: the first photo gets it as is, later photos
// get a view number so each one differs, and videos say they're a video.

const MAX_ALT = 500; // Shopify allows 512

function clean(title) {
  return String(title || '').replace(/\s+/g, ' ').trim();
}

// kind: 'IMAGE' | 'VIDEO' | 'EXTERNAL_VIDEO' | 'MODEL_3D'; imageIndex is 0-based among photos only.
function mediaAlt(title, kind, imageIndex) {
  const t = clean(title);
  if (!t) return '';
  let alt;
  if (kind === 'VIDEO' || kind === 'EXTERNAL_VIDEO') alt = `${t}, video`;
  else if (!imageIndex) alt = t;
  else alt = `${t}, view ${imageIndex + 1}`;
  return alt.slice(0, MAX_ALT);
}

// Alt text we may replace: blank, or a bare file name left by an upload ("IMG_0609.MOV").
// Anything else was written by a person and is left alone.
function needsAlt(alt) {
  const a = String(alt || '').trim();
  if (!a) return true;
  return /^[\w\-. ()]+\.(mov|mp4|m4v|jpe?g|png|heic|heif|webp|gif)$/i.test(a);
}

module.exports = { mediaAlt, needsAlt };
