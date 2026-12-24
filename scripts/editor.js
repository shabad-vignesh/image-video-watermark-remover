const icon = key => `<i data-icon="${key}"></i>`
const toolButton = (id, title, glyph) =>
  `<button id="${id}" aria-label="${title}" title="${title}">${icon(glyph)}</button>`

const playback = `<div class="playback">
  <button id="play" aria-label="Play">${icon('Play')}${icon('Pause')}</button>
  <span id="time">0:00</span><input type="range" id="timeline" min="0" max="1" value="0" step="0.001" aria-label="Video position">
  <span id="length"></span><button id="mute" aria-label="Mute">${icon('Volume2')}${icon('VolumeX')}</button>
</div>`

const imageOutput = `<label class="field" for="mode">Processing
  <select id="mode"><option value="quality" selected>Quality</option><option value="fast">Fast</option></select></label>
  <p id="mode-note">Quality uses a wider repair radius and edge refinement. Fast is quicker on large images.</p>
  <label class="field" for="format">Output format
  <select id="format"><option value="image/png">PNG</option><option value="image/jpeg">JPEG</option><option value="image/webp">WebP</option></select></label>
  <label class="slider-field" id="quality-field" hidden>Quality <output id="quality-value" for="quality">95%</output>
    <input type="range" id="quality" min="1" max="100" value="95">
  </label>`
const videoOutput = `<label class="field" for="mode">Processing
  <select id="mode"><option value="fast">Fast</option><option value="quality">Quality</option></select></label>
  <p id="mode-note">Fast uses a smaller repair radius and quicker encoding. Quality takes longer and uses less compression.</p>`

export function editorPanel(kind) {
  const video = kind === 'video'
  const formats = video ? 'MP4, MOV or WebM' : 'JPG, JPEG, PNG or WebP'
  const accept = video ? '.mp4,.webm,.mov' : '.png,.jpeg,.jpg,.webp'
  return `<noscript>Please enable JavaScript to use the editor.</noscript>
    <input type="file" id="picker" hidden accept="${accept}" aria-label="Select a ${kind}">
    <div id="drop" class="drop">
      <div class="drop-main">
        <span class="drop-icon">${icon(video ? 'FileVideoCamera' : 'ImageUp')}</span>
        <h2>Drop ${video ? 'a video' : 'an image'} here</h2>
        <p>${formats} <span id="limits"></span></p>
        <button id="choose" class="button primary">${icon('FolderOpen')} Choose ${kind}</button>
        <button id="sample" class="text-link">Try a sample ${kind} ${icon('ArrowRight')}</button>
      </div>
      <div class="drop-foot">${icon('ShieldCheck')}Files stay on your device</div>
    </div>
    <div class="feedback" role="alert" id="error" hidden></div>
    <div class="feedback" role="status" id="notice" hidden></div>
    <div class="feedback" role="status" id="memory" hidden></div>
    <div id="busy" hidden>
      <div><span id="progress-text" role="status"></span><progress max="1" aria-label="Processing progress"></progress></div>
      <button id="cancel" class="button secondary">Cancel</button>
    </div>
    <div id="studio" hidden>
      <section class="workarea panel" aria-label="Media preview">
        <div class="file-row"><div><h2 id="filename" tabindex="-1"></h2><p id="metadata"></p></div>
          <button class="small-button" id="replace">${icon('FolderOpen')} Change file</button>
        </div>
        <div id="viewport">
          <div id="stage">
            ${video ? '<video playsinline preload="auto" id="source" aria-label="Original video"></video><video playsinline preload="auto" hidden id="movie" aria-label="Processed video"></video>' : '<img id="source" alt="Original image" draggable="false">'}
            <canvas id="mask"></canvas>
            <div id="comparison" class="comparison" data-compare hidden>
              <img id="clean" alt="Repaired result" draggable="false">
              <span class="tag before">Before</span><span class="tag after">After</span>
              <div class="divider"><span>${icon('ChevronLeft')}${icon('ChevronRight')}</span></div>
              <input type="range" value="50" min="0" max="100" aria-label="Before and after comparison">
            </div>
          </div>
        </div>
        ${video ? playback : ''}
        <div class="tools">
          <div>${toolButton('undo','Undo','Undo2')}${toolButton('redo','Redo','Redo2')}
            <button id="reset">${icon('RotateCcw')}Reset</button></div>
          <div>${toolButton('out','Zoom out','ZoomOut')}<button id="fit" title="Fit to view">100%</button>${toolButton('in','Zoom in','ZoomIn')}</div>
        </div>
        <div class="review" id="review" hidden>
          <button id="edit" class="small-button">${icon('SquareDashed')}Edit selection</button>
          ${video ? '<div class="switches" id="switches"><button id="original" aria-pressed="false">Original</button><button id="processed" aria-pressed="true">Processed</button></div>' : ''}
        </div>
        <p id="hint">Drag to select a region or choose a corner. Use the handles to resize it.</p>
      </section>
      <section class="settings panel" aria-label="Editing controls">
        <div class="settings-group">
          <h2>Selection</h2>
          <div class="switches">
            <button id="rect" aria-pressed="true">${icon('SquareDashed')}Rectangle</button>
            <button id="brush" aria-pressed="false">${icon('Brush')}Brush</button>
          </div>
          <label id="size-field" class="slider-field" hidden>Brush size <output id="size-value" for="size">40 px</output>
            <input id="size" type="range" min="1" max="200" value="40">
          </label>
          <label class="field" for="preset">Corner preset
            <select id="preset">
              <option value="">Custom</option><option value="bottom-right">Bottom right</option>
              <option value="bottom-left">Bottom left</option><option value="top-right">Top right</option><option value="top-left">Top left</option>
            </select>
          </label>
          <div class="dimensions">
            <label>Width (px)<input id="width" type="number" inputmode="numeric" min="1" disabled></label>
            <label>Height (px)<input id="height" type="number" inputmode="numeric" min="1" disabled></label>
          </div>
        </div>
        <div class="settings-group">${video ? videoOutput : imageOutput}</div>
        <div class="settings-group">
          <label class="permission"><input type="checkbox" id="permission">I own this media or have permission to remove the selected mark.</label>
          ${video ? `<button id="preview" class="button secondary">${icon('Eye')}Preview frame</button>` : ''}
          <button id="process" class="button primary">${icon('Sparkles')}Process ${kind}</button>
          <a id="download" class="button primary" hidden download>${icon('Download')}Download ${kind}</a>
          <p id="saved-info" hidden></p>
        </div>
      </section>
    </div>`
}
