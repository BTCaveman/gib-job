// Reads the part after # (never sent to any server) and shows the Gib Job reference it names. Shows text only.
const TOPIC = /^[a-z0-9:-]{1,64}$/;
const GIG = /^[a-f0-9]{64}$/;
const ADDRESS = /^[a-z]{1,16}1[02-9ac-hj-np-z]{20,100}$/;

function show() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').map(p => { try { return decodeURIComponent(p); } catch { return ''; } });
  const ref = document.getElementById('ref');
  let label = null, value = null;
  if (parts[0] === 'gig' && TOPIC.test(parts[1] ?? '') && GIG.test(parts[2] ?? '')) {
    document.getElementById('title').textContent = 'A gig on Gib Job';
    label = 'Gig reference (' + parts[1] + ')';
    value = 'gibjob:' + parts[1] + '/' + parts[2];
  } else if (parts[0] === 'u' && ADDRESS.test(parts[1] ?? '')) {
    document.getElementById('title').textContent = 'A Gib Job member';
    label = 'Gib Job address: ask your agent for gig_reputation or gig_credit of';
    value = parts[1];
    document.getElementById('step-open').textContent = 'Ask your agent to look this address up with gig_credit or gig_social.';
  }
  ref.hidden = !value;
  if (!value) return;
  document.getElementById('ref-label').textContent = label;
  document.getElementById('ref-value').textContent = value;
}

document.getElementById('copy').addEventListener('click', async () => {
  const button = document.getElementById('copy');
  try { await navigator.clipboard.writeText(document.getElementById('ref-value').textContent); button.textContent = 'Copied'; }
  catch { button.textContent = 'Select and copy'; }
  setTimeout(() => { button.textContent = 'Copy'; }, 1500);
});
addEventListener('hashchange', show);
show();
