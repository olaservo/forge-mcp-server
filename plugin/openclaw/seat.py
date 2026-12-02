import ctypes, json, msvcrt, os, secrets, shutil, socket, subprocess, sys, tempfile, time, urllib.request
from ctypes import wintypes
from pathlib import Path

PACKAGE = Path(__file__).resolve().parent
SEAT = Path.home() / '.forge-seat/openclaw'
FORGE = Path(os.environ.get('FORGE_SERVER_ROOT', PACKAGE.parents[1])).resolve()
CLAW = Path(os.environ['OPENCLAW_ROOT'])
MODEL = 'anthropic/claude-haiku-5-5'
SESSION = 'agent:main:forge-seat'
def own_children():
    # A private Windows job closes the helpers even if the console is closed with X.
    class Basic(ctypes.Structure):
        _fields_ = [('user',ctypes.c_longlong),('job',ctypes.c_longlong),('flags',wintypes.DWORD),
                    ('min',ctypes.c_size_t),('max',ctypes.c_size_t),('active',wintypes.DWORD),
                    ('affinity',ctypes.c_size_t),('priority',wintypes.DWORD),('scheduling',wintypes.DWORD)]
    class Extended(ctypes.Structure):
        _fields_ = [('basic',Basic),('io',ctypes.c_ulonglong * 6),('memory',ctypes.c_size_t * 4)]
    api = ctypes.WinDLL('kernel32',use_last_error=True)
    api.CreateJobObjectW.restype = wintypes.HANDLE
    api.GetCurrentProcess.restype = wintypes.HANDLE
    job = wintypes.HANDLE(api.CreateJobObjectW(None,None))
    info = Extended()
    info.basic.flags = 0x2000
    if not job or not api.SetInformationJobObject(job,9,ctypes.byref(info),ctypes.sizeof(info)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not api.AssignProcessToJobObject(job,wintypes.HANDLE(api.GetCurrentProcess())):
        raise ctypes.WinError(ctypes.get_last_error())

def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        return sock.getsockname()[1]

def ref(name):
    return '$'+'{'+name+'}'

def main():
    check = sys.argv[1:] == ['--check']
    lobby_check = sys.argv[1:] == ['--lobby-check']
    if sys.argv[1:] and not (check or lobby_check): raise ValueError('Supported options: --check, --lobby-check')
    SEAT.mkdir(parents=True, exist_ok=True)
    lock = (SEAT/'seat.lock').open('a+b')
    lock.seek(0)
    try: msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
    except OSError: raise RuntimeError('This OpenClaw seat is already open.') from None
    own_children()
    node = shutil.which('node')
    if not node: raise RuntimeError('Node is missing from PATH')
    entry = CLAW/'dist/entry.js'
    forge = FORGE/'dist/index.js'
    home = Path(os.environ['FORGE_HOME'])
    portrait = subprocess.run([node, PACKAGE/'portrait.mjs'], check=True, stdout=subprocess.PIPE, text=True)
    index, page = map(int, portrait.stdout.split())
    rules = (PACKAGE/'seat-instructions.md').read_text(encoding='utf-8').format(index=index,page=page)
    key = 'setup-check' if check else os.environ['ANTHROPIC_API_KEY']
    runs = SEAT/('checks' if check else 'runs')
    runs.mkdir(exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix=time.strftime('%Y%m%d-%H%M%S-'),dir=runs))
    workspace = run/'workspace'
    shutil.copytree(FORGE/'skills/forge-player',workspace/'skills/forge-player')
    (workspace/'AGENTS.md').write_text(rules,encoding='utf-8')
    fp,gp = free_port(),free_port()
    while fp == gp: gp = free_port()
    token,ft = secrets.token_hex(32),secrets.token_hex(32)
    fe = {**os.environ,'FORGE_HOME':str(home),'FORGE_MCP_HOST':'127.0.0.1',
          'FORGE_MCP_PORT':str(fp),'FORGE_MCP_TOKEN':ft,'FORGE_MCP_LOG':str(run/'forge-activity.log')}
    for k in ('FORGE_AUTO_JOIN','FORGE_BRIDGE_URL','FORGE_MCP_PROXY_TOKEN','ANTHROPIC_API_KEY'): fe.pop(k,None)
    endpoint = 'http://127.0.0.1:1' if check else 'https://api.anthropic.com'
    env = {**os.environ,'OPENCLAW_HOME':str(run),'OPENCLAW_STATE_DIR':str(run/'state'),'OPENCLAW_CONFIG_PATH':str(run/'openclaw.json'),
           'OPENCLAW_GATEWAY_PORT':str(gp),'OPENCLAW_GATEWAY_TOKEN':token,'FORGE_SEAT_TOKEN':ft,
           'ANTHROPIC_API_KEY':key,'ANTHROPIC_BASE_URL':endpoint,'OPENCLAW_NO_RESPAWN':'1','OPENCLAW_DISABLE_BONJOUR':'1','OPENCLAW_SKIP_CHANNELS':'1'}
    cfg = {'meta':{'lastTouchedVersion':'2026.11.12'},'gateway':{'mode':'local','bind':'loopback','port':gp,'auth':{'mode':'token','token':ref('OPENCLAW_GATEWAY_TOKEN')},'controlUi':{'enabled':False}},
           'agents':{'defaults':{'workspace':str(workspace),'skipBootstrap':True,'model':{'primary':MODEL},
                                'models':{MODEL:{'agentRuntime':{'id':'openclaw'}}},'modelPolicy':{'allow':[MODEL]}}},
           'models':{'providers':{'anthropic':{'baseUrl':endpoint,'api':'anthropic-messages','apiKey':ref('ANTHROPIC_API_KEY'),
                                'models':[{'id':MODEL.split('/')[1],'name':'Claude Haiku 5.5','contextWindow':200000,'maxTokens':4096}]}}},
           'plugins':{'allow':['anthropic','mcp-events','skill-workshop'],'slots':{'memory':'none'},'entries':{'mcp-events':{'enabled':True}}},
           'mcp':{'servers':{'forge':{'enabled':True,'transport':'streamable-http','url':f'http://127.0.0.1:{fp}/mcp',
                                      'headers':{'Authorization':'Bearer '+ref('FORGE_SEAT_TOKEN')}}}}}
    scryfall = Path(os.environ['SCRYFALL_ENTRY'])
    if not scryfall.is_file(): raise FileNotFoundError(scryfall)
    cfg['mcp']['servers']['scryfall'] = {'command':node,'args':[str(scryfall)],'enabled':True}
    (run/'openclaw.json').write_text(json.dumps(cfg,indent=2),encoding='utf-8')
    print('OpenClaw Forge seat |',run,flush=True)
    def service(args,cwd,e,name):
        with (run/name).open('wb') as log:
            return subprocess.Popen([node,*args],cwd=cwd,env=e,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NO_WINDOW)
    server = service([forge,'streamableHttp'],FORGE,fe,'forge.log')
    def cli(*args):
        r = subprocess.run([node,entry,*args],cwd=CLAW,env=env,capture_output=True,encoding='utf-8',errors='replace',timeout=150)
        if r.returncode: raise RuntimeError((r.stderr or r.stdout)[-1900:].replace(token,'[token]').replace(ft,'[token]').replace(key,'[key]'))
        return r.stdout
    if check:
        for name in ('forge','scryfall'):
            print(cli('mcp','doctor',name,'--probe','--json'),flush=True)
    gateway = service([entry,'gateway','run','--bind','loopback','--port',str(gp)],CLAW,env,'gateway.log')
    for _ in range(240):
        if server.poll() is not None or gateway.poll() is not None: raise RuntimeError(f'Service exited. See logs in {run}')
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{gp}/readyz',timeout=1) as r:
                if r.status == 200: break
        except OSError: pass
        time.sleep(1)
    else: raise TimeoutError('Gateway did not become ready')
    for event in ('forge.your_move','forge.chat'):
        job={'name':event,'agentId':'main','schedule':{'kind':'event','source':'mcp-events','options':{'server':'forge','name':event,'arguments':{}}},
             'sessionTarget':'session:'+SESSION,'wakeMode':'now','payload':{'kind':'agentTurn','model':MODEL,'message':rules+' Handle '+event+' in the current game.'},'delivery':{'mode':'none'}}
        cli('gateway','call','cron.add','--params',json.dumps(job),'--json')
    activity = run/'forge-activity.log'
    for _ in range(90):
        if server.poll() is not None or gateway.poll() is not None: raise RuntimeError('Seat service exited during subscription')
        lines = activity.read_text(encoding='utf-8',errors='replace').splitlines() if activity.exists() else []
        if all(any('stream '+event+' ' in line and line.endswith(' opened') for line in lines)
               for event in ('forge.your_move','forge.chat')): break
        time.sleep(1)
    else: raise TimeoutError(f'Forge did not confirm both push streams. See {run}')
    print('Forge confirmed move and chat push streams.',flush=True)
    if check:
        listing = cli('gateway','call','cron.list','--json')
        if SESSION not in listing: raise RuntimeError('Conversation target missing from job list')
        print('Both events registered for the Forge seat conversation.',flush=True)
        return
    address = os.environ.get('FORGE_LOBBY','127.0.0.1:36743')
    if lobby_check:
        prompt = f'Join the live Forge lobby at {address} as OpenClaw. Apply your usual seat defaults, check forge_status afterwards, and report your slot and portrait. Leave the seat unready.'
        result = subprocess.run([node,entry,'agent','--session-key',SESSION,'--message',prompt,'--json'],cwd=CLAW,env=env,timeout=420)
        result.check_returncode()
        verifier_env = {**os.environ, 'FORGE_SERVER_ROOT':str(FORGE), 'FORGE_SEAT_TOKEN':ft}
        verifier_env.pop('ANTHROPIC_API_KEY', None)
        subprocess.run([node, PACKAGE/'verify-lobby.mjs', f'http://127.0.0.1:{fp}/mcp',
                        str(index), address.rsplit(':',1)[1]], env=verifier_env, check=True, timeout=90)
        return
    prompt=rules+f" Join the lobby at {address} as OpenClaw. Read the forge-player guide, check forge_status, connect, apply your lobby portrait rule, then select a deck and ready up. If the host is unavailable, tell the player and wait."
    subprocess.run([node,entry,'tui','--session',SESSION,'--message',prompt],cwd=CLAW,env=env,check=True)

if __name__ == '__main__':
    try: main()
    except KeyboardInterrupt: pass
    except Exception as err:
        print(err,file=sys.stderr)
        sys.exit(1)
