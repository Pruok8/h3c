# -*- coding: utf-8 -*-
"""MCP 工具 schema（从 server.py 抽出）。

只放纯数据：工具名、描述、inputSchema。处理函数仍在 server.py 的 TOOL_HANDLERS 里。
改 schema 只动本文件，不必碰 4000 行的 server.py。
"""

TOOLS: list[dict] = [
    {
        "name": "hcl_list_devices",
        "description": (
            "并发探测 HCL（H3C Cloud Lab）设备的 telnet 控制台，返回每个端口的"
            "主机名 / 型号 / 是否可达。只读，无副作用。\n"
            "参数：ports（可选，整数数组。不传则按【显式配置的 ports > 从拓扑 .net 的 "
            "device_id 推导（控制台端口 = 30000 + device_id）> 内置兜底 30001..30010】"
            "的顺序决定，输出末尾会写明这次用的是哪一种）；"
            "model（可选 bool，默认 true，是否跑 display version 取型号）；"
            "prompt_timeout（可选 float，默认 25，等提示符的超时）；workers（可选 int，最多 10）。\n"
            "返回：每台一行 `端口 主机名 型号 UP|DOWN`，随后列出连不上的端口及原始错误，"
            "再给出可达合计、端口来源。单台失败不影响其他端口。\n"
            "注意：HCL 出厂配置下所有设备提示符都是默认的 H3C，主机名不具区分度。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "ports": {"type": "array", "items": {"type": "integer"},
                          "description": "要探测的控制台端口列表，默认 30001..30010"},
                "model": {"type": "boolean", "description": "是否读取型号（默认 true）"},
                "prompt_timeout": {"type": "number", "description": "等待提示符的超时秒数，默认 25"},
                "workers": {"type": "integer", "description": "并发线程数，1..10，默认 10"},
            },
        },
    },
    {
        "name": "hcl_topology",
        "description": (
            "解析 HCL 的 .net 拓扑文件（INI 风格），返回设备表与连线表。只读，无副作用。\n"
            "参数：net_file（可选，.net 文件路径；不传则用配置里的 net_file。\n"
            "★ 两者都没有时**直接报错，不会去猜**：同一个 D:\\NET 下有十几个不同实验的 .net，"
            "按时间挑最新一个会把 A 套的设备表贴到 B 套的验证上）。\n"
            "返回：设备表（名称 / 型号 / device_id / 控制台端口=30000+device_id）与连线表"
            "（`本端设备 本端端口 <-> 对端设备 对端端口`）。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"net_file": {"type": "string", "description": "HCL .net 拓扑文件路径"}},
        },
    },
    {
        "name": "hcl_run_command",
        "description": (
            "在一台 HCL 设备上执行**只读**命令并返回回显。有副作用的风险被白名单挡住："
            "命令必须以 display / show / ping / tracert / traceroute 开头（大小写不敏感），"
            "其他命令一律拒绝。\n"
            "参数：port（必填 int，控制台端口，如 30008）；command（必填 str）；"
            "timeout（可选 float，默认 20；`ping`、大表 `display` 建议 60~240）；"
            "max_chars（可选 int，默认 4000；超长回显截断）。\n"
            "★ 截断时**完整回显会写到证据文件**并在返回里给出路径，数据不丢。\n"
            "项目实战建议：用设备自带管道缩小范围最省，例如 "
            "`display current-configuration | include bgp`、`... | begin interface`。\n"
            "返回：命令回显（截断时末尾给出完整文件路径）。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "port": {"type": "integer", "description": "HCL 控制台端口，例如 30008"},
                "command": {"type": "string", "description": "只读命令，如 display version"},
                "timeout": {"type": "number", "description": "命令超时秒数，默认 20"},
                "max_chars": {"type": "integer", "description": "回显截断字符数，默认 4000（截断部分落盘）"},
            },
            "required": ["port", "command"],
        },
    },
    {
        "name": "hcl_get_facts",
        "description": (
            "一次性读取一台设备的 display version + display clock + display device，"
            "返回**提炼后的短摘要**（≤25 行：型号、Comware 版本、运行时间、设备时间、单板状态），"
            "不把原始回显整段丢回。只读，无副作用。\n"
            "参数：port（必填 int）；timeout（可选 float，默认 30）。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "port": {"type": "integer", "description": "HCL 控制台端口"},
                "timeout": {"type": "number", "description": "单条命令超时秒数，默认 30"},
            },
            "required": ["port"],
        },
    },
    {
        "name": "hcl_apply_plan",
        "description": (
            "按 plan.json 给设备批量下发配置。**默认 dry_run=true 只预演**，"
            "必须显式传 dry_run:false 才会真正碰设备（写操作）。\n"
            "参数：plan_json（必填，路径，格式 {\"devices\":[{\"name\":..,\"port\":..,"
            "\"commands\":[..],\"verify\":[..]}]}，commands 只写配置正文，不用写 system-view）；"
            "only（可选，设备名，逗号分隔）；save（可选 bool，默认 false，下发后 save force）；"
            "dry_run（可选 bool，默认 true）；timeout（可选 float，默认 60，慢命令用 180~240）；"
            "workers（并发设备数，1..5，默认 4）；"
            "echo_commands（可选 bool，默认 **false**）；"
            "verify_changed（可选 bool，默认 **false**，下发前后回读配置做变化校验）；"
            "allow_destructive（可选 bool，默认 **false**）。\n"
            "★ 破坏性命令（reboot / reset saved-configuration / format / restore factory）"
            "默认**被拒绝**；确实要做才传 allow_destructive=true，且放行的每条都会在结果里回执。\n"
            "★ 预演默认**不回显整份计划**（计划文件本来就是调用方写的，回显是纯重复："
            "13 台 × 几十条 = 几千字符，改一次配置就重烧一遍）。默认只给：逐台条数、"
            "每台前 3 条抽样、以及**预检**——破坏性命令、会命中自动应答 Y 的命令、未给 port 的设备。"
            "预检还静态检查 5 类事故：命令重复、`reboot` 前没有 `save`、同设备多个 OSPF 进程号、"
            "「后缀不收参数」黑名单（`undo port m-lag group` / `undo port access vlan` / "
            "`undo port link-aggregation group` 不能带编号）、同网段双 IP。预检只提示，不阻断。\n"
            "★ verify_changed=true 时额外做**回读校验**：每台下发前后各读一次 "
            "`display current-configuration`，逐条列出「下发后配置无变化（可能没生效）」的命令；"
            "并比对 `display saved-configuration`，若 running 变了而 startup 没变则提示「改了但没保存」。"
            "校验失败只多几行说明，**绝不影响下发**。\n"
            "返回：紧凑汇总（每台一行 `SW1 下发 12 条 报错 0`）+ 报错明细；完整回显写到"
            " evidence\\<时间戳>\\<设备>.txt 并在结果里给出路径。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "plan_json": {"type": "string", "description": "计划文件路径"},
                "only": {"type": "string", "description": "只处理这些设备名，逗号分隔"},
                "save": {"type": "boolean", "description": "下发后执行 save force，默认 false"},
                "dry_run": {"type": "boolean", "description": "默认 true 只预演；false 才真正下发"},
                "timeout": {"type": "number", "description": "单条命令超时秒数，默认 60"},
                "workers": {"type": "integer", "description": "并发设备数，1..5，默认 4"},
                "echo_commands": {"type": "boolean",
                                  "description": "预演时回显全部命令，默认 false（只给条数+抽样+预检）"},
                "verify_changed": {
                    "type": "boolean",
                    "description": "默认 false。true 时下发前后各回读一次 current-configuration，"
                                   "列出「下发后配置无变化（可能没生效）」的命令，并比对 "
                                   "saved-configuration 提示「改了但没保存」。只附加信息，不影响下发"},
                "allow_destructive": {
                    "type": "boolean",
                    "description": "默认 false：reboot / reset saved-configuration / format 等"
                                   "破坏性命令会被拒绝。确实要做才传 true（放行的每条都会回执）"},
            },
            "required": ["plan_json"],
        },
    },
    {
        "name": "hcl_verify",
        "description": (
            "跑验证矩阵：按 checklist.json 逐项下发断言命令并给出结果。只读（只跑 display/ping 类命令）。\n"
            "参数：checklist_json（必填，路径，格式 {\"checks\":[{\"id\":..,\"port\":..,\"desc\":..,"
            "\"cmd\":..,\"expect\":[正则..],\"expect_not\":[正则..],\"timeout\":可选}]}）；"
            "only（可选，逗号分隔的 id 前缀）；timeout（可选 float，默认 15）；"
            "workers（可选 int，默认 8，**跨设备并发**线程数）；"
            "attempts（可选 int，默认 2，**未判定**时最多跑几遍）。\n"
            "★ 结果状态**区分「已判定」与「未判定」**：\n"
            "  PASS = 命令跑完且断言成立；\n"
            "  FAIL = 命令跑完但断言不成立 —— **只有这个是真红**；\n"
            "  TIMEOUT / ERROR / UNREACHABLE / SKIP = **没能判定**（命令超时、控制台错误、"
            "连不上、清单缺 port），**不代表断言不成立**，重跑一次通常就过。\n"
            "  合计行把两类分开计数，并把真红与未判定的 id 分别列出来。\n"
            "语义与 skill 的 verify.py 一致：expect 里的正则**全部命中**才 PASS；expect_not 要求"
            "一个都不命中；都不给则只检查没有 Comware 报错；同一 port 的多项复用同一条连接"
            "（组内串行，且受 per-port 互斥保护，不会与别的工具同时进同一控制台）。\n"
            "返回：每项一行 `<状态> id desc | 证据片段` + 分开计数的合计行；完整回显与"
            "机器可读汇总写到证据文件（给出路径）。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "checklist_json": {"type": "string", "description": "验证清单文件路径"},
                "only": {"type": "string", "description": "只跑这些 id 前缀，逗号分隔"},
                "timeout": {"type": "number", "description": "单条命令超时秒数，默认 15"},
                "workers": {"type": "integer", "description": "跨设备并发线程数，1..8，默认 8"},
                "attempts": {"type": "integer",
                             "description": "未判定（超时/错误）时的最多尝试次数，默认 2；1 = 不重试"},
            },
            "required": ["checklist_json"],
        },
    },
    {
        "name": "hcl_search_memory",
        "description": (
            "在 H3C 实验记忆库（skill 的 references/cases.md、gotchas.md、aliases.md）里检索"
            "踩过的坑与案例。排障第一动作。只读，无副作用。\n"
            "参数：keywords（必填，字符串或字符串数组）；any（可选 bool，默认 false = 组间 AND，"
            "true = 任一命中即可）；max（可选 int，默认 5，最多返回几个小节）。\n"
            "同义词扩展：aliases.md 每行用 | 分隔的词互为同义词，关键词命中同义词组内任一词即算命中。\n"
            "返回：命中小节标题 + 命中行（每节最多 20 行）+ 文件名与行号。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "keywords": {"oneOf": [{"type": "string"},
                                       {"type": "array", "items": {"type": "string"}}],
                             "description": "关键词，单个字符串或字符串数组"},
                "any": {"type": "boolean", "description": "任一关键词命中即可（默认 false = 全部命中）"},
                "max": {"type": "integer", "description": "最多返回几个小节，默认 5"},
            },
            "required": ["keywords"],
        },
    },
    {
        "name": "hcl_link_watch",
        "description": (
            "链路只读巡检：用 display interface brief 判断若干链路两端的物理状态，"
            "返回每条一行 `name intf 本端 UP|DOWN|ADM | 对端 ...` + 合计。"
            "ADM 表示人工 shutdown，不算故障。**不做自动复位**（只读）。\n"
            "参数：links（必填数组，元素 {\"name\":..,\"port\":30008,\"intf\":\"GE1/0/20\","
            "\"peer_port\":30001,\"peer_intf\":\"GE0/0\"}；port/peer_port 可省略，改用 devices 映射或按"
            "设备名扫描）；timeout（可选 float，默认 25）。\n"
            "返回：每条链路的诊断行（含物理/协议状态），末尾给出 UP/DOWN/ADM/未知 合计。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "links": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "port": {"type": "integer"},
                            "intf": {"type": "string"},
                            "peer_port": {"type": "integer"},
                            "peer_intf": {"type": "string"},
                        },
                    },
                    "description": "链路数组",
                },
                "timeout": {"type": "number", "description": "命令超时秒数，默认 25"},
            },
            "required": ["links"],
        },
    },
    {
        "name": "hcl_doctor",
        "description": (
            "环境自检：一条命令定位“为什么连不上 / 为什么改了没生效”。只读。\n"
            "依次检查：python 与编码环境、配置来源（含「配置到底来自哪个文件」）、探测端口与来源、"
            "设备名映射、拓扑 .net 是否存在且可解析、记忆库与证据/状态目录、以及各控制台的可达性。\n"
            "参数：ports（可选，覆盖探测端口）；net_file（可选）；probe（可选 bool，默认 true，"
            "是否真的去连控制台）；prompt_timeout（默认 8）；workers（默认 10）。\n"
            "返回：分节报告（✅/⚠️/❌）+ 结论 + 建议先修哪一项。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "ports": {"type": "array", "items": {"type": "integer"},
                          "description": "要探测的控制台端口；不传则按配置/拓扑推导"},
                "net_file": {"type": "string", "description": "HCL .net 拓扑文件路径"},
                "probe": {"type": "boolean", "description": "是否真的连控制台探测（默认 true）"},
                "prompt_timeout": {"type": "number", "description": "等待提示符的秒数，默认 8"},
                "workers": {"type": "integer", "description": "并发线程数，1..10，默认 10"},
            },
        },
    },
    {
        "name": "hcl_cfgdiff",
        "description": (
            "配置快照与对比：把 `display current-configuration` 存成基线，之后与它逐行 diff。"
            "设备侧**只读**；快照写在 <state_dir>/snapshots/ 下。\n"
            "参数：action（snapshot | diff | list，默认 diff）；port（单台）或 "
            "ports（批量，数组，**并发处理**，可选 names 同名数组）；"
            "name（设备名，用于快照文件名，默认 port-<端口>）；against（对比哪一份基线快照，"
            "默认自动选该前缀下最新的一份）；timeout（默认 60）；max_chars（默认 200000）；"
            "workers（批量并发线程数，默认 8）；max_lines（每台打印的 diff 行数上限，默认 200，"
            "0 = 不截断）；detail（auto|summary|changed|full，默认 auto）；"
            "grep（正则，只保留匹配的改动行）。\n"
            "★ `detail=auto`：**单台**给带上下文的统一 diff；**批量**只给逐台摘要"
            "（否则 13 台 × 200 行会把上下文灌爆）。`summary` 只有增删行数；"
            "`changed` 只列改动行；`grep` 例如 \"isis|bgp\" 只看某几处改动。\n"
            "★ **完整 diff 一律落盘**并在结果里给出路径（diff-<设备名>.diff），任何 detail 都不丢数据。\n"
            "返回：list 列出快照；snapshot 给出路径/行数/字节/sha1；diff 给出摘要 + 选定粒度的改动；"
            "批量时每台一段 + 合计行。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["snapshot", "diff", "list"],
                           "description": "snapshot 存基线 / diff 对比 / list 列出快照"},
                "port": {"type": "integer", "description": "HCL 控制台端口（单台），例如 30008"},
                "ports": {"type": "array", "items": {"type": "integer"},
                          "description": "批量：多台控制台端口，并发处理"},
                "names": {"type": "array", "items": {"type": "string"},
                          "description": "批量：与 ports 一一对应的设备名（可选）"},
                "name": {"type": "string", "description": "设备名，用于快照文件名"},
                "against": {"type": "string", "description": "基线快照文件名或绝对路径"},
                "timeout": {"type": "number", "description": "命令超时秒数，默认 60"},
                "max_chars": {"type": "integer", "description": "回显截断字符数，默认 200000"},
                "workers": {"type": "integer", "description": "批量并发线程数，1..8，默认 8"},
                "max_lines": {"type": "integer",
                              "description": "每台打印的 diff 行数上限，默认 200；0 = 不截断"},
                "detail": {"type": "string", "enum": ["auto", "summary", "changed", "full"],
                           "description": "diff 粒度；auto = 单台给统一 diff、批量给摘要"},
                "grep": {"type": "string",
                         "description": "正则过滤改动行，例如 isis|bgp（只看某几处改动）"},
            },
        },
    },
    {
        "name": "hcl_lab_state",
        "description": (
            "读写 lab 状态 JSON（默认 <state_dir>/lab-state.json），用来在多次调用之间记住"
            "“做到哪一步了”。写操作每次先备份到 <状态文件>.bak-<时间戳>。\n"
            "参数：action（get | set | merge | delete | history，默认 get）；path（可选，换一个状态文件）；"
            "data（set/merge 用，JSON 对象）；key（delete 用，字符串或数组）；note（可选，写入 _note 字段）。\n"
            "返回：get 给出当前内容；set/merge/delete 给出改动摘要 + 备份文件名 + 新内容；history 列出备份。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["get", "set", "merge", "delete", "history"],
                           "description": "默认 get"},
                "path": {"type": "string", "description": "状态文件路径；默认 <state_dir>/lab-state.json"},
                "data": {"type": "object", "description": "set/merge 要写入的对象"},
                "key": {"description": "delete 要删的键，字符串（逗号分隔）或字符串数组"},
                "note": {"type": "string", "description": "可选备注，写入 _note"},
            },
        },
    },
    {
        "name": "hcl_report",
        "description": (
            "把拓扑 / 设备可达性 / 链路 / 验证矩阵 / lab 状态汇成一份 Markdown 报告并存盘。"
            "设备侧只读；报告默认写到 <evidence_root>/<时间戳>/report.md。\n"
            "参数：title；out（输出路径）；sections（逗号分隔，默认全选 topology,devices,links,verify,state）；"
            "net_file；ports；links（links 小节需要，不传就跳过并说明原因）；"
            "checklist_json 与 only（verify 小节需要）；state（状态文件路径）；"
            "model / prompt_timeout（设备小节）；timeout；inline（默认 false，只回路径 + 前 40 行预览）；"
            "preview_lines（默认 40）。\n"
            "返回：报告文件路径 + 行数/字节 + 前若干行预览（inline=true 时给全文）。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "报告标题"},
                "out": {"type": "string", "description": "报告输出路径（默认 evidence 下的时间戳目录）"},
                "sections": {"type": "string",
                             "description": "逗号分隔：topology,devices,links,verify,state（默认全部）"},
                "net_file": {"type": "string", "description": ".net 拓扑路径"},
                "ports": {"type": "array", "items": {"type": "integer"}, "description": "设备探测端口"},
                "links": {"type": "array", "items": {"type": "object"}, "description": "链路数组"},
                "checklist_json": {"type": "string", "description": "验证清单文件路径"},
                "only": {"type": "string", "description": "验证项 id 前缀，逗号分隔"},
                "state": {"type": "string", "description": "lab 状态文件路径"},
                "model": {"type": "boolean", "description": "设备小节是否读型号（默认 false，更快）"},
                "prompt_timeout": {"type": "number", "description": "等提示符秒数，默认 8"},
                "timeout": {"type": "number", "description": "命令超时秒数"},
                "inline": {"type": "boolean", "description": "true = 连报告全文一起返回（默认 false，只预览）"},
                "preview_lines": {"type": "integer", "description": "预览行数，默认 40"},
            },
        },
    },
    {
        "name": "hcl_memory_write",
        "description": (
            "把这次踩到的经验**追加**写回记忆库（cases.md 或 gotchas.md）。\n"
            "★ 默认 dry_run=true：只打印“将要追加什么”，不碰文件；真要写入必须显式 dry_run:false。"
            "写入前自动备份成 <文件>.bak-<时间戳>。只追加到已有文件，不会替你新建知识库。\n"
            "参数：kind（case | gotcha，默认 case）；title（必填）；body（必填，Markdown 正文）；"
            "id（可选；case 默认自动分配 C-00N）；date（默认今天）；tags（关键词，写进 cases 索引表）；"
            "one_line（cases 索引表的“一句话症状”）；section（gotcha 的 ## 分类标题）；"
            "file（可选，直接指定目标文件）；dry_run（默认 true）。\n"
            "返回：dry_run 给出预览；真写入给出目标路径/备份名/字节变化，并提示用 hcl_search_memory 复验。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["case", "gotcha"], "description": "默认 case"},
                "title": {"type": "string", "description": "条目标题（case 用场景，gotcha 用症状）"},
                "body": {"type": "string", "description": "Markdown 正文"},
                "id": {"type": "string", "description": "条目 id；case 默认自动分配 C-00N"},
                "date": {"type": "string", "description": "日期，默认今天"},
                "tags": {"type": "string", "description": "关键词（逗号分隔），写进 cases 索引表"},
                "one_line": {"type": "string", "description": "cases 索引表的一句话症状"},
                "section": {"type": "string", "description": "gotcha 归属的 ## 分类标题"},
                "file": {"type": "string", "description": "直接指定目标文件"},
                "dry_run": {"type": "boolean", "description": "默认 true：只预览不写"},
            },
            "required": ["title", "body"],
        },
    },
]

