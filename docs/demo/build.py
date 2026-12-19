"""Build a portable walkthrough from the captions and original screen captures."""
from pathlib import Path
import base64, html, re
root = Path(__file__).resolve().parent
def media(p):
    return "data:image/"+p.suffix[1:]+";base64,"+base64.b64encode(p.read_bytes()).decode()
seal = media(root/'../../console/assets/seal.webp')
esc=html.escape
graphics={
'map':('One approved task',[
 ('OpenClaw + plugin','Chooses an operation • sends a request'),
 ('Pirlo controller','Checks rules • asks the owner on the phone'),
 ('OpenShell sandbox','Runs the task • enforces approved routes'),
 ('Service','Receives the authenticated request')]),
'setup':('Keep the roles separate',[
 ('Owner  /  phone','Review links • rules • Vault • revoke'),
 ('Control host','Pirlo + SQLite • OpenShell gateway • providers'),
 ('Agent host or isolated account','OpenClaw + Pirlo plugin • worker API only'),
 ('Destination','UniFi Protect • Network • other reviewed service')]),
'plugin':('Pairing checklist',[
 ('01   Enable paired mode','Controller and plugin must agree.'),
 ('02   Allow the plugin ID','Use pirlo in the agent’s tool allowlist.'),
 ('03   Pair once','Give the code to the gateway privately.'),
 ('04   Verify discovery','Check gateway name and agent IDs in Agents.')]),
'chat':('Illustrative conversation',[
 ('You','Is the Front Door camera online? Don’t move it.'),
 ('Plugin  /  captured text','main asks for "View cameras · Front Door" for 1 min.'),
 ('Owner','Review in Pirlo  →  Deny'),
 ('Suggested reply','You declined the check, so I don’t know its status.')]),
'tools':('Paired mode',[
 ('pirlo_list_access','List visible operations and valid inputs.'),
 ('pirlo_run','Request, wait, run once and release.'),
 ('pirlo_request_access','Open a grant for a longer task.'),
 ('pirlo_access_status','Check the outcome or wait for a decision.'),
 ('pirlo_execute','Run Python or supply approved MCP arguments.'),
 ('pirlo_release_access','Close the grant early.')]),
'files':('Return only what is needed',[
 ('Short answer','Up to 4,000 characters, keeping the start and end.'),
 ('Files','Up to five regular files, 3 MiB combined.'),
 ('Workspace','pirlo-files/ holds a fresh folder per result.'),
 ('Delivery','The agent can send the path via MEDIA:<path>.')]),
'examples':('Try these prompts',[
 ('Protect  /  View cameras','“Which cameras are offline? Names only.”'),
 ('Protect  /  View cameras','“Send a current Front Door snapshot. Don’t move it.”'),
 ('Network  /  View network','“How many clients are on Default? No names.”'),
 ('Lab only  /  Move a camera','“Move the test camera to preset 1 and get a snapshot.”')]),
'mcp':('Synthetic MCP example',[
 ('Reviewed tool','move_camera'),
 ('Allowed arguments','camera = front_door   •   preset = 1'),
 ('OpenShell  /  tool boundary','Other tool → 403. Same tool, other preset → 200 in the control test.'),
 ('Pirlo  /  argument boundary','Wrong preset, extra argument or changed descriptor → refused.')]),
'cut':('Proposed edit   /   02:30',[
 ('00:00 – 00:25','A real question and the trust problem.'),
 ('00:25 – 00:55','Pair, choose the service, show a working key.'),
 ('00:55 – 01:25','Ask in OpenClaw and approve on the phone.'),
 ('01:25 – 02:05','Prove the allowed read and blocked move.'),
 ('02:05 – 02:30','Show the result, verified closure and takeaway.')])}
pages=[]
for l in (root/'chapters.txt').read_text().splitlines():
    if ' | ' in l:
        cat,title,art=l.split(' | ')
        pages.append((cat,title,art,[]))
    elif l: pages[-1][3].append(l)
out=[];opts=[];used=set()
for i,(cat,title,art,lines) in enumerate(pages,1):
    opts.append(f'<option value="{i}">{i:02}  /  {esc(title)}</option>')
    if art.startswith('@'):
        name,rows=graphics[art[1:]]
        right='<div class="graphic '+art[1:]+'"><small>'+esc(name)+'</small>'+''.join('<div><b>'+esc(a)+'</b><span>'+esc(b)+'</span></div>' for a,b in rows)+'</div>'
    else:
        right=''
        for file in art.split():
            used.add(file)
            right+=f'<img class="screen" tabindex="0" src="{media(root/"screens"/(file+".png"))}" alt="{esc(file.replace("-"," "))}" title="Enlarge capture">'
    notes=''.join(('<aside>'+esc(l[2:])+'</aside>') if l.startswith('> ') else '<p>'+esc(l)+'</p>' for l in lines)
    tag='Verified lab output' if art=='gateway' else 'Plugin test output' if art=='plugin' else 'Guide' if art.startswith('@') else 'Synthetic demo'
    out.append(f'<section id="p{i}"><header><img src="{seal}">Pirlo <em>/</em> {esc(cat)} <small>{tag}　·　{i:02} / {len(pages)}</small></header><main><article><h1>{esc(title)}</h1>{notes}</article><figure class="{"wide" if "desktop-entry" in art else ""}">{right}</figure></main></section>')
assert used=={p.stem for p in (root/'screens').glob('*.png')}, used.symmetric_difference({p.stem for p in (root/'screens').glob('*.png')})
doc=(root/'template.html').read_text().replace('PAGES_HERE',''.join(out)).replace('OPTIONS_HERE',''.join(opts))
(root/'Pirlo.html').write_text(doc)
print(len(pages),'pages',len(used),'images')

# Optional, standalone filming and setup notes. The walkthrough itself uses only the standard library.
try:
    import markdown
except ImportError:
    print("Skipping the optional filming and setup HTML. Markdown sources are available.")
else:
    for source, name in [('VIDEO.md','Video'), ('README.md','Start')]:
        body=markdown.markdown((root/source).read_text(),extensions=['tables','fenced_code'])
        body=body.replace('href="VIDEO.md"', 'href="Video.html"')
        for label in ['Pirlo.html','Pirlo-preview.html','Pirlo.pdf']:
            body=body.replace('<strong>'+label+'</strong>',f'<a href="{label}">{label}</a>')
        css="""body{max-width:810px;margin:auto;background:#fbfaf6;color:#182635;font:18px/1.58 system-ui;padding:30px 6vw}h1,h2{font:normal 2.5em/1.1 Georgia,serif;letter-spacing:-.025em}h2{font-size:1.8em;margin:1.6em 0 .7em}h3{border-top:1px solid #c5c4bd;padding-top:22px;margin-top:34px;color:#82391f}a{color:#185584}pre,code{font-size:.92em;overflow-wrap:anywhere}pre{white-space:pre-wrap;background:#142335;color:white;padding:18px;border-radius:12px}th,td{padding:9px;border-bottom:1px solid #dbd7cc;text-align:left}td:first-child{min-width:90px}nav{display:flex;flex-wrap:wrap;gap:20px;font-size:15px}nav a{font-weight:bold;text-decoration:none}strong{color:#713118}h2,h3{break-after:avoid}p,pre,li{break-inside:avoid}@media print{nav{display:none}body{padding:0;font-size:12px}}"""
        (root/(name+'.html')).write_text('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pirlo • '+name+'</title><style>'+css+'</style><nav><a href="Start.html">Start here</a><a href="Pirlo.html">Walkthrough</a><a href="Pirlo-preview.html">Try approvals</a><a href="Video.html">Shot list</a><a href="Pirlo.pdf">PDF</a></nav>'+body+'</html>')
