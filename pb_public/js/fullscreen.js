import { fullscreenButton, playerCard, video, videoStage } from './dom.js';
import { state } from './state.js';
import { showRoomStatus } from './ui.js';

function updateFullscreenButton() {
  const fullscreen = document.fullscreenElement === playerCard;
  fullscreenButton.textContent = fullscreen ? 'Exit fullscreen' : 'Fullscreen';
  fullscreenButton.setAttribute('aria-label', fullscreen ? 'Exit fullscreen' : 'Enter fullscreen');
  playerCard.classList.remove('controls-hidden');
  clearTimeout(state.fullscreenControlsTimer);
  if (fullscreen) scheduleFullscreenControlsHide();
}

function showFullscreenControls() {
  playerCard.classList.remove('controls-hidden');
  scheduleFullscreenControlsHide();
}

function scheduleFullscreenControlsHide() {
  clearTimeout(state.fullscreenControlsTimer);
  if (document.fullscreenElement !== playerCard || playerCard.querySelector('.fullscreen-controls :focus')) return;
  state.fullscreenControlsTimer = setTimeout(() => playerCard.classList.add('controls-hidden'), 3000);
}

function updateFullscreenVideoFit() {
  if (document.fullscreenElement !== playerCard || !video.videoWidth || !video.videoHeight) return;
  const { width, height } = videoStage.getBoundingClientRect();
  if (!width || !height) return;
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  video.style.width = `${Math.floor(video.videoWidth * scale)}px`;
  video.style.height = `${Math.floor(video.videoHeight * scale)}px`;
}

function scheduleFullscreenLayout() {
  if (document.fullscreenElement !== playerCard) return;
  if (!state.fullscreenLayoutFrame) {
    state.fullscreenLayoutStarted = performance.now();
    state.fullscreenLayoutPrevious = '';
    state.fullscreenLayoutStableFrames = 0;
    state.fullscreenLayoutFrame = requestAnimationFrame(checkFullscreenLayoutStability);
  }
}

function checkFullscreenLayoutStability() {
  state.fullscreenLayoutFrame = 0;
  if (document.fullscreenElement !== playerCard) return;
  const fullscreenRect = playerCard.getBoundingClientRect();
  const stageRect = videoStage.getBoundingClientRect();
  const viewport = window.visualViewport;
  const current = [
    fullscreenRect.width, fullscreenRect.height, stageRect.width, stageRect.height,
    viewport?.width || innerWidth, viewport?.height || innerHeight,
  ].map(Math.round).join(':');
  state.fullscreenLayoutStableFrames = current === state.fullscreenLayoutPrevious ? state.fullscreenLayoutStableFrames + 1 : 0;
  state.fullscreenLayoutPrevious = current;
  if (state.fullscreenLayoutStableFrames >= 3 || performance.now() - state.fullscreenLayoutStarted >= 2500) {
    updateFullscreenVideoFit();
    return;
  }
  state.fullscreenLayoutFrame = requestAnimationFrame(checkFullscreenLayoutStability);
}

async function lockLandscapeIfFullscreen() {
  if (document.fullscreenElement !== playerCard) return;
  const orientation = screen.orientation;
  if (!orientation?.lock) {
    showRoomStatus('Fullscreen started. Automatic landscape rotation is not supported by this browser.');
    return;
  }
  try {
    await orientation.lock('landscape');
    scheduleFullscreenLayout();
  } catch (error) {
    showRoomStatus(`Fullscreen started, but automatic landscape rotation was blocked: ${error.message}`);
  }
}

export function initFullscreen() {
  ['pointermove', 'pointerdown', 'touchstart', 'keydown'].forEach((eventName) => {
    playerCard.addEventListener(eventName, showFullscreenControls, { passive: eventName === 'touchstart' });
  });
  playerCard.querySelector('.fullscreen-controls').addEventListener('focusin', () => {
    clearTimeout(state.fullscreenControlsTimer);
    playerCard.classList.remove('controls-hidden');
  });
  playerCard.querySelector('.fullscreen-controls').addEventListener('focusout', scheduleFullscreenControlsHide);
  window.addEventListener('resize', () => {
    scheduleFullscreenLayout();
  });
  window.addEventListener('orientationchange', () => {
    scheduleFullscreenLayout();
  });
  window.visualViewport?.addEventListener('resize', scheduleFullscreenLayout);
  video.addEventListener('loadedmetadata', scheduleFullscreenLayout);
  const fullscreenResizeObserver = new ResizeObserver(() => scheduleFullscreenLayout());
  fullscreenResizeObserver.observe(playerCard);
  fullscreenResizeObserver.observe(videoStage);

  fullscreenButton.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement === playerCard) await document.exitFullscreen();
      else if (playerCard.requestFullscreen) {
        await playerCard.requestFullscreen();
        await lockLandscapeIfFullscreen();
      }
      else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      else showRoomStatus('Fullscreen is not supported by this browser.');
    } catch (error) {
      showRoomStatus(`Could not change fullscreen mode: ${error.message}`, true);
    }
  });
  document.addEventListener('fullscreenchange', updateFullscreenButton);
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement === playerCard) scheduleFullscreenLayout();
    else {
      cancelAnimationFrame(state.fullscreenLayoutFrame);
      state.fullscreenLayoutFrame = 0;
      video.style.removeProperty('width');
      video.style.removeProperty('height');
    }
  });
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement !== playerCard) screen.orientation?.unlock?.();
  });
  return fullscreenResizeObserver;
}
