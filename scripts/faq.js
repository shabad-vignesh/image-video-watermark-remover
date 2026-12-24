const questions = [
  ['Do my files leave my device?', 'No. Your browser reads the file and runs the editing tools on your device. The site downloads the processing software when needed. It never sends us your photos, clips or selections.'],
  ['Can I remove a watermark from any file?', 'Only edit media you own or have permission to change, including permission to remove the visible mark. Keep required credits and AI disclosures. Check the terms of the service that created your media.'],
  ['Which file formats work?', 'Images can be JPEG, PNG or WebP. Videos can be MP4, MOV or WebM if your browser can decode the tracks. Try an H.264 MP4 with AAC audio for broad compatibility.'],
  ['Is ClearFrame AI free to use?', 'Yes. Both editors are free, without an account or a credit limit. File limits help protect your browser from running out of memory.'],
  ['Will the result look exactly like the original scene?', 'Inpainting estimates missing detail from nearby pixels. Small marks over smooth areas work best. Faces, lettering, strong edges and complex textures can smear. Use a tight selection and check the result before saving.'],
  ['What happens to resolution, quality and audio?', 'Exports keep the original display dimensions. PNG avoids additional lossy compression. JPEG and WebP use the quality you choose. Video is re-encoded, and variable frame rates may become constant. Supported audio is copied or converted when needed.'],
  ['Can I remove an object that moves?', 'The same selection is used for every frame. It suits fixed logos, date stamps and stationary objects. Moving subjects can leave a visible patch. Preview a few different frames first.'],
  ['Does this affect AI provenance?', 'ClearFrame AI only targets visible areas you select. It does not try to remove invisible signals such as SynthID. Saving an edit can change or drop metadata and invalidate signed credentials. Keep the original file and preserve all required disclosures.'],
  ['Why is my clip slow to process?', 'Video decoding, repair and encoding run on your device. Keep the tab open and in the foreground. Try Fast mode, close other tabs or trim a short segment before editing. Use Cancel to stop and release the worker.'],
  ['Can I recover an edit after closing the tab?', 'The site has no cloud history. Download the edited copy before changing files or leaving the editor. Keep your original separately.']
]
export const faq = (all = false) => `<div class="questions">${questions.slice(0, all ? questions.length : 5).map(([q, a]) =>
  `<details><summary>${q}<i data-icon="Plus"></i></summary><p>${a}</p></details>`).join('')}</div>`
