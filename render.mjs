// Fetch this job's payload from the app, render it, post the file back.
//
// The payload carries the product's own CDN image URLs (no R2 needed) and the
// look the merchant chose. The output goes to a signed URL that the app hands
// straight to Shopify; nothing is stored on our side.

const payloadUrl = process.env.PAYLOAD_URL;
const outputUrl = process.env.OUTPUT_URL;

if (!payloadUrl || !outputUrl) {
  console.error("PAYLOAD_URL and OUTPUT_URL are both required");
  process.exit(1);
}

const spec = await (await fetch(payloadUrl)).json();
console.log("job", JSON.stringify({ jobId: spec.jobId, images: (spec.images || []).length, aspect: spec.aspect }));
