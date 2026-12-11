"""zhihu-spyder 配置。

所有可调参数集中在这里，命令行参数会覆盖同名项。
"""
import os

# ---------------------------------------------------------------- 站点
ZHIHU_HOME = "https://www.zhihu.com/"
ZHIHU_DOMAIN = "www.zhihu.com"

# 列表接口（members 下的 articles / answers 是分页主力）
MEMBER_API = "https://www.zhihu.com/api/v4/members/{token}"
ARTICLES_API = ("https://www.zhihu.com/api/v4/members/{token}/articles"
                "?include=content,excerpt,voteup_count,comment_count"
                "&offset={offset}&limit={limit}&sort_by=created")
ANSWERS_API = ("https://www.zhihu.com/api/v4/members/{token}/answers"
               "?include=content,excerpt,voteup_count,comment_count"
               "&offset={offset}&limit={limit}&sort_by=created")
PINS_API = ("https://www.zhihu.com/api/v4/members/{token}/pins"
            "?include=content,excerpt,like_count,comment_count"
            "&offset={offset}&limit={limit}&sort_by=created")

# 单实体接口（列表没带 content 时用它补）
ANSWER_DETAIL_API = ("https://www.zhihu.com/api/v4/answers/{id}"
                     "?include=content,voteup_count,comment_count,created_time,updated_time")
ARTICLE_DETAIL_API = ("https://www.zhihu.com/api/v4/articles/{id}"
                      "?include=content,voteup_count,comment_count,created,updated,title")

# 评论接口（v5；v4 已下线）
COMMENTS_API = ("https://www.zhihu.com/api/v4/comment_v5/{kind}/{id}/root_comment"
                "?order_by={order}&limit={limit}&offset={offset}")
REPLIES_API = ("https://www.zhihu.com/api/v4/comment_v5/comment/{cid}/child_comment"
               "?order_by={order}&limit={limit}&offset={offset}")

# 页面地址
PROFILE_URL = "https://www.zhihu.com/people/{token}"
PROFILE_TAB_URL = "https://www.zhihu.com/people/{token}/{tab}"
ANSWER_URL = "https://www.zhihu.com/question/{qid}/answer/{aid}"
ARTICLE_URL = "https://zhuanlan.zhihu.com/p/{id}"
PIN_URL = "https://www.zhihu.com/pin/{id}"

# ---------------------------------------------------------------- 抓取参数
REQUEST_DELAY = 2.0          # 每次请求基础间隔（秒）
DELAY_JITTER = 0.6           # 随机抖动，避免机械节奏
MAX_RETRIES = 3
PAGE_SIZE = 20               # 列表接口单页条数（接口上限 20，调大反而容易被风控）
COMMENT_PAGE_SIZE = 10       # 评论接口实际每页只给 10 条，传 20 也白搭
NAV_TIMEOUT = 40000          # 页面导航超时 ms

# 评论抓取策略（可以按需调，直接决定 EPUB 体积）
SCAN_COMMENTS = 100          # 按赞同排序扫描前 N 条主楼（为了捞答主回复）
MAX_COMMENTS = 50            # 正文里最终保留的主楼数
MAX_REPLIES = 10             # 每个主楼最多保留多少条回复（答主回复不受限）
COMMENT_PAGES = 30           # 单篇最多翻多少页评论（硬上限，防跑飞）

# ---------------------------------------------------------------- 输出
# 规则跟 xueqiu-spyder 完全一致：产物落在「当前工作目录」的 ./output/<昵称>/。
# 也就是你在哪个目录下执行 python main.py，产物就出现在那个目录的 output 里
# （和雪球插件的 宁静的冬日M / 自在谷 并列放在同一个 output 下）。
# 想换位置：--output <目录>，或环境变量 ZHIHU_OUTPUT_DIR。
DEFAULT_OUTPUT_DIR = os.environ.get("ZHIHU_OUTPUT_DIR") or "./output"
ASSETS_DIR = "_assets"
RAW_DIR = "_raw"
INDEX_NAME = "00_目录.md"
META_NAME = "_meta.json"
STATE_NAME = "_state.json"
TOPICS_NAME = "_topics.json"

DEFAULT_SORT = "likes"       # likes | time
SERIES_TOPIC = "系列专题"

# ---------------------------------------------------------------- 浏览器
CHROME_CANDIDATES = [
    os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
    os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
    os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
    os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
    os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
]
PROFILE_DIR = os.environ.get(
    "ZHIHU_PROFILE_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), ".chrome-debug-profile"),
)
DEBUG_PORT = int(os.environ.get("ZHIHU_DEBUG_PORT", "9223"))
HEADLESS = os.environ.get("ZHIHU_HEADLESS", "0") == "1"
USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36")
