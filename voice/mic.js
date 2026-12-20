const button = document.getElementById('allow');
const status = document.getElementById('status');

button.addEventListener('click', async () => {
  status.textContent = '';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(track => track.stop());
    button.hidden = true;
    document.getElementById('teach').hidden = false;
    status.textContent = 'All set. Close this tab, then hold V in the vInder panel and say "right" or "left".';
  } catch (e) {
    const { state } = await navigator.permissions.query({ name: 'microphone' });
    status.textContent = e.name === 'NotFoundError' ? 'No microphone found. Plug one in and try again.'
      : state === 'denied' ? 'The microphone is blocked. Click the icon at the left of the address bar, allow the microphone, then try again.'
      : 'The microphone wasn\'t allowed. Try again when you\'re ready.';
  }
});
