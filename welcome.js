const ALL = { origins: ['<all_urls>'] };
const show = (granted) => {
  document.getElementById('grant').hidden = granted;
  document.getElementById('done').hidden = !granted;
};
chrome.permissions.contains(ALL).then(show);
document.getElementById('grant').addEventListener('click', async () => {
  show(await chrome.permissions.request(ALL).catch(() => false));
});
