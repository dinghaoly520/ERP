#!/usr/bin/env python3
"""136i 变异自查：在 /tmp 镜像里逐个改坏源码，看 bid-tag-readability 这一份用例抓不抓得住。

只动 /tmp/136i-mut 下的副本（从工作区整份拷 src，node_modules 是指到工作区的链接——拆的时候先删链接本身）。
每个变异体跑一遍这份用例，记录挂掉的用例、错误的类型和原因。

变异体五项：(编号, 改动, 原文, 改成, 指望)
  · 改动是一个文件（原文、改成是字符串，改一处；原文必须恰好出现一次）——也可以是一张清单
    [(文件, 原文, 改成), …]（几处一起改，用在双变异体上）；
  · 原文写成 APPEND：往文件末尾追加；写成 None：新建文件；写成 (新路径, MOVE, 原路径)：把文件挪走；
  · 指望 = 一张清单 [(用例名片段, 错误类型, 原因片段), …]：这些用例必须挂，错误的类型对得上，原因里有那个片段，
    才算「被守住」——挂了但原因不对不算；
  · 指望 = 等价：按设计不该挂（改写法不改行为，或者与本用例管的事无关）——挂了算误报。双变异体（D 组）也放这里：
    把用例里的一条断言弄瞎、同时做上面一个源码改动，用例应当全过——说明那个改动正是被这条断言抓住的。
  指望 = 一张清单、改动里带着 TEST（J 组，反证）：把用例里让某个对照样本通过的、「不报」的那一行弄瞎，同时做同一个源码改动，
    样本应当红——证明它不报靠的是这一行规矩，不是碰巧。

二十九组：
  C  样式表——改坏 bids.css（另有几条改 globals.css、shared.css：标签的文字颜色写在别的样式表里也要抓住）；
  P  页面——标签的类名：光秃秃的 b-tag、三元里一支没带变体、类名经过变量/常量/函数、新文件用了标签没进清单；
  H  提交页草稿恢复提示条——小字带弱化色、外面包一层、新加一行、内联样式、带条件前缀的颜色类、提示条没了内容；
  A  提示条根节点与正文容器——提交页的小字继承的是它的文字色：常规文字色那条排到四个色调的规则前面、挪进条件块或分层里、
   被删、被改值；色调规则改成权重更高的写法、带 !important、带填充色、写到别的样式表；放正文的容器自己设了文字颜色；
  R  第二位评审者（review-136i-b）第一轮照提交 309b75e0c 的用例手写的 101 个，原样搬过来、逐条登记处置：上一版漏网的现在指望挂，
   上一版误报的现在记作等价，口径外的记作等价并写明；
  X  第三版新加的检查各配的几个（嵌在规则里的条件块、重新定义 --foreground、带 ! 的几种写法、提示条外层的任意后代选择器、
   提示条的三元写法、.js/.jsx 文件用到标签、标签上的内联样式、类名经函数拼接……）；
  Y  把样式表和页面再过一遍配的（:is() 里嵌 :not()、属性选择器里带空格、& 写在后面、带透明度修饰符的颜色类、带 ! 的字号……）；
  K  共用的去注释那一份（改它的规矩，校准那条用例应当红）；
  Z  用例自己那段「共用的去注释会吃掉哪里」的比较（改用例里的原文），第九条校准用例应当红；
  W  第二位评审者第二轮（对着 8 条的那一版）手写的 35 个，原样搬过来、逐条登记处置；
  V  把样式表和提交页再过一遍自己配的 28 个（提示条里用到本文件组件的几种写法、外面再包一层的几种、
   :nth-child(… of S) 套在 :is()、:not() 里……）；
  T  第二位评审者第三、四轮（对着 9 条的那一版）手写的 22 个，原样搬过来、逐条登记处置；
  U  自己照着补的 14 个：转义引号配对的三个样本（评审者那两个本身花括号就不配对，报「读不了」是对的），和提交页里小字的
   另外几种写法（花括号里隔着 ||、包在空片里、放进别的属性里、条件表达式里选一个；另有三个对照）；
  B  第二位评审者第五、六轮（对着提交 3b3831601 的 9 条用例）手写的 98 个，原样搬过来、逐条登记处置；另有自己照着补的 57 个
   （给双变异体配的样本：取值的另几种流法、外面几层的属性展开、地址上放着样式、提示条根节点的透明度……）；
  E  第三位评审者（review-136i-c）对着提交 4f1d1cdda 的用例（第四版）手写的 24 个，原样搬过来、逐条登记处置，另加一个换了类的对照（E04b）；
  G  自己照第五版的新规矩补的 94 个：根节点类名拼法的取值与认不出、解构出来的元素、事件处理属性的各层写法与非 on 开头的
   渲染用属性、透明度与滤镜的工具类和样式表规则、SVG 画的字、图标位置包字、包着 children 的几层经函数或调用转一道、对象里按变量
   取一项、提示条组件的别的写法（memo、forwardRef、类组件）、外层组件是类组件时事件处理挂的是 this.×× 的方法；
  E2 第三位评审者续审（对着第五版草稿）的 14 个样本，原样搬过来、逐条登记处置：必改 2 条（根节点类名经 += 接上淡色类、根节点上展开属性），
   建议 7 条里评审者的 11 个和评审者先立住的 2 个对照，加自己给建议 5 配的对照 1 个；
  L  自己照第六版的新规矩补的 99 个：续审那批的对照 19 个（评审者的样本旁边，每条规矩各配的「该过」或「该这么报」），
   自查样本 80 个（根节点类名经 += 接上去的、枚举成员、根节点上展开属性、滤镜的参数——样式表规则里和工具类里、SVG 的字
   fill/stroke 写在样式表的类里和继承、名字是 on 开头的渲染属性的各种写法（按名字找；换了名字的解构在哪一段都认；分不清读没读的
   当它读了）、包着提示条的组件里的渲染属性、数组按数字下标取一项、
   图标位置里经空片包字）；
  RC 第三位评审者第三轮续审（对着第六版草稿）的 14 个样本，原样搬过来、逐条登记处置（他的原号记在注释里）：必改 4 条（内联箭头转一道的事件处理用的函数、
   数组的余项、接到组件参数上的 +=、SVG 的字上写透明度属性）、建议 3 条（不带上下文、只按标签选的规则给 SVG 的字设 fill；别的函数里同名的 +=；
   hue-rotate 转整数圈）——第六版漏网或误报，这一版起照评审者的期望；复核用的对照 6 个照旧。编号用 RC：E3 开头的会和 E30–E37 混在一起，
   按前缀只跑一组时不方便（W 这个字母留给上面第二位评审者第二轮那一组，那一组的编号其实是 N 开头）；
  S  自己照第七版、第八版的新规矩补的 397 个（第七版九批 230 个、第八版十批 167 个）。第七版的：样式表给提示条里面的元素设透明度、滤镜、动画、蒙版的规则，
   给 SVG 的字设 fill-opacity、stroke-opacity 的各种写法；
   SVG 的字上写透明度属性；不带上下文、只按标签选的 text { fill }；事件处理用的函数一层层往下算（useCallback 里包着的、递归的、几个函数互相调的）；
   解构余项只认从 props 上解构的；+= 绑在同一处；工具类里的滤镜、透明度、动画、任意值属性；文字颜色的各种工具类写法；SVG 的字在别的本文件组件里画、
   引用处外面带着的类；包着提示条的组件带 fill、fill-opacity；另有给第七版每条新规矩配双变异体、配反证时补的对照（等于不变的不算的那些、声明里的名字不算用到的那几行）。
   第八版的：svg、g 用展示属性包着本文件组件画的字（引用处在 svg 里面时带进定义；同一个组件在 svg 外面、里面各用到一处的各算各的）；类组件的构造器；
   样式表和工具类里带 -webkit- 前缀的、简写长写的先后和 !important；animate-[…]；标签上的 filter、mask 属性；[filter:none]；类组件的事件处理用的函数、换名字和取绑定副本；
   方括号属性名大小写不分；另有配双变异体、反证时补的对照（原名只交给事件处理的四种、两条都带 !important 的先后、blur(0em)）；
  RH 第三位评审者第八轮（对着定稿改了一行的定稿修订稿）的 24 个样本：必改 1 条（图标位置放自闭合的本文件组件、children 属性——漏网），改了；
   建议 1 条（.b-alert-ico > svg 这类挂在图标下面的规则照拦——存量多报）按口径保留、文件头写明；
  RI 第三位评审者第九轮（对着第八轮修完的第八版）的 27 个样本：必改 1 条（return 里调认不出的函数、类组件 this.t() 渲染出字——漏网），改了；
  RJ 第三位评审者第十轮（终审，小范围）的 13 个样本：必改 0 条、建议 1 条（裸子类继承基类 render 的认不出——口径内，文件头写明）；
   其余是第九轮两处改动的正反例（类组件 this.×× 的几种样子、return 里调本文件函数、useMemo、外部调用带着函数参数）；
  RD 第三位评审者第四轮续审（对着第七版草稿）的 28 个样本，原样搬过来、逐条登记处置：必改 2 条（svg、g 用展示属性给本文件组件画的字上色、调透明度；
   类组件构造器参数上的解构余项），建议 3 条（样式表和工具类里 -webkit-mask-image、-webkit-animation 不认；animation 长写在前、简写在后时判反；animate-[none] 误报）
   ——第七版漏网或误报，第八版起照评审者的期望；复核用的对照照旧；
  RE 第三位评审者第五轮续审（对着第八版的头一稿）的 22 个样本：必改 0 条、建议 1 条（工具类 [-webkit-filter:blur(2px)] 不认），改了；
   其余是复核上一轮五条处置的和两条口径的运行证实（按名字找画着字的定义会误连同名的引用、解构换名字不算换名字——都是多报，维持）；
  RF 第三位评审者第六轮（小范围复核，对着第八版的第二稿）的 15 个样本：必改 0 条、建议 0 条；是第五轮以后三处改动的正反例和两条口径的运行证实；
  RG 第三位评审者第七轮（对着删掉两处多余的判断以后的第八版定稿）的 19 个样本：必改 0 条、建议 0 条；19 个全按指望（挂 16、过 3）；另把删掉的两处原样放回去做了 10 个等价对照，逐条结果相同。
  J  反证 125 个：把用例里让对照样本通过的、「不报」的那一行弄瞎（改用例里的原文），同时做同一个源码改动，样本应当红；
  D  双变异体（把用例的断言弄瞎）。

「读不了」是按设计拦下的：共用的去注释按 TypeScript 的规矩写、不认字符串，样式表里有下面几种写法时会吃掉规则或留着记号，
遇见就报，不猜。认法不是按写法一条条对，是把共用的那一份去完注释的文本和按样式表的规矩去注释的结果比（两边都不留空白、
字符串内容、注释），对不上的第一个字在哪一行就报哪一行：
  字符串里写着斜杠星号、后面还有别的注释结尾（会吃到那个结尾）；左花括号紧挨着注释开头、后面有注释结尾紧挨右花括号，
  中间还有别的字（整段被当成 JSX 注释去掉）；注释里写着整行的双斜杠（那一行最先被去掉，这段注释就收不住口）；
  注释紧贴着字母数字写（去完还留着记号）。
  后面再没有注释结尾的字符串里的斜杠星号吃不掉什么，照常按值抓。
字符串没收口（样式表的字符串不能跨行）的也报「读不了」；字符串外的反斜杠转义下一个字（转义的引号是个标识符，不是字符串的开头）。
「按设计拦下」还有几条：守着的那条规则挪进 @layer（层里的先后算不了）；小字换成自带文字颜色的手写类（量不了它的对比度）；
  标签上展开属性；提示条里面、外面包着的几层上展开属性，在标签上写颜色（color 属性、<font>），用 jsx()、createElement()、
  cloneElement() 造元素、改 children（认不出，报出来；document.createElement 这些是操作页面上别的节点的，不算；事件处理里的不算）；
  提示条里面、外面包着的几层、提示条根节点带透明度的、滤镜让字变淡变糊的（整段变淡，和文字颜色变浅是一个效果；opacity-100、
  opacity-[1] 这些等于不变的不算；滤镜按规范看参数——drop-shadow(…) 和等于没有的不算：opacity(1)、blur(0)、grayscale(0)、hue-rotate(0deg)，
  不写参数的按规范取缺省值：blur() 是 0、grayscale() 是全效；blur(2px)、brightness(0.8)、contrast(0.92)、grayscale(1)、不认识的函数、
  url()、var() 算）；样式表里让它们变淡的规则（.b-alert--readable { opacity }、.b-alert-body { filter }、span { opacity }、
  .x * { opacity }；提示条里面的元素带着的类在样式表里设了透明度、滤镜、动画、蒙版的——图标那个位置的类不在内，只淡图标、选择器最后一段落在图标上的那一条（.b-alert-ico { opacity }）不拦，
  短标题的类在内；挂在图标下面的（.b-alert-ico > svg、.b-alert-ico span）认不清、照拦）；图标的位置（b-alert-ico）包着字（字跟着图标用色调色；经空片 <>…</> 包着的也算；
  children 属性、本文件里渲染文字的自闭合组件也算；本文件以外的自闭合组件、裸子类继承基类 render 的认不出）；SVG 里画的字自己设 fill、stroke 的
  （fill、stroke 属性和 fill-、stroke- 工具类；它带着的类在样式表里设了 fill、stroke 的也算——fill、stroke 是继承的，外面几层带着的类
  也算；currentColor、none 不算）；透明度的工具类和方括号里直接写的（[opacity:.5]）同一个判法，等于不变的不算（opacity-100、[opacity:1]）；
  动画、蒙版的设了就算——animate-×（只有 animate-none、animate-spin、animate-bounce 不算；主题里自定义的认不出，也算）、[animation:…]、[animation-name:…]、
  [mask-image:…]、[mask:…]（值是 none 的不算），样式表里的 animation、animation-name、mask、mask-image 同一个判法；滤镜工具类（blur-sm、blur-[2px]、
  brightness-50、grayscale、hue-rotate-90……）按规范看参数：等于没有的不算（blur-none、hue-rotate-0，转了整数圈的 hue-rotate-360、hue-rotate-[1turn]），
  不带数字的 blur 取缺省值 8px、不带数字的 grayscale、invert、sepia 是全效，不带数字的 brightness、contrast、saturate 在 Tailwind 4.3 里不生成样式，不算；
  SVG 里画的字上写透明度属性的（opacity、fill-opacity、stroke-opacity，写成 fillOpacity 的也一样；包着它的 svg、g 上写的也算）等于 1 的不算，取不到值的报认不出；
  方括号里的 [fill-opacity:0.5]、[stroke-opacity:0.5] 和 fill-red-500/50、[fill:…] 算字的透明度和颜色（[fill:none]、[fill:currentColor]、fill-current、
  fill-inherit、fill-transparent 这些等于不画的、跟着外面用的，不算），只对着 SVG 的字算；fill-opacity-50、fill-opacity-[0.5] 这种写法在 Tailwind 4.3 里
  不生成样式，不算；不带上下文、只按标签选的规则给 SVG 的字设 fill、stroke 的（text { fill }、svg { fill }、* { fill }）算，前面写着提示条的
  .b-alert text { fill } 也查，带别的上下文的（svg text { fill }）不查（同下面「选择器带着别的上下文的不算」）；SVG 的字一路带着的类（它自己的、
  它所在那一段里往外每一层元素的、进本文件组件的定义时从引用处带下来的、提示条根节点的）在样式表里设了 fill、stroke、fill-opacity、stroke-opacity 的也算；
  字在别的本文件组件里用 SVG 画时，引用处外面每一层带的工具类（fill-[#67c23a]、[fill-opacity:0.45]）也算——同一个组件用两处的两处各算各的，
  一层套一层进来的每一层都算；包着提示条的组件带的 fill、stroke、字的透明度，只在提示条里有 SVG 画的字时才算；提示条里面写内联样式的（不改颜色的也写——这份用例分不清）；提示条根节点的类名里
  拼进去的本文件的变量、函数、组件参数取不到值的（认不出）、之后经 += 接上去的一段取不到值的（认不出；接上去以后种数超过 64 种的
  也是）；提示条根节点上展开属性的（认不出——带进来什么看不见）；对象里用方括号取一项、下标取不到值的（{RECOVERY_NOTES[kind]}，认不出；
  下标取得到值的进它指着的那一项；数组按数字下标取一项，越界的、这一项空着的、展开出来的认不出）；提示条里面
  给图标写了文字颜色工具类的（这份用例分不清组件渲染出来的是图标还是文字；图标要带色调色，像提示条自己的图标那样用登记过的
  手写类）；本文件的组件按属性决定带不带色的（两支都查，不看属性）；提示条整个挪进本文件组件的（调用处那一层不是提示条组件
  自己——找不到，停下来要人看）。
口径外（记作等价）：-webkit-text-stroke、按容器选到标签的选择器、属性选择器、小字挪到提示条外面、标签上不带 ! 的文字颜色
  工具类（压不过没进分层的基础类那条规则）；从别的文件引入的组件、函数、常量读不到，和调非本文件的函数（返回文字的居多）一样
  不进去查、也不报；外面几层只拦带 ! 的和给里面的元素设颜色的（*:、**:、[&_x]:）——不带 ! 的压不过提示条根节点自己的文字色；
  外面那层是本文件组件的，只算它定义里包着 children 的那几层元素（并排的够不着提示条里面），children 不是直接渲染出来的
  （传给了别的组件、改过、没渲染、经函数或调用转了一道）才全查——全查时报话写明「包着提示条的组件里，分不清哪几层真包着它，全查」，
  不说「外面包着的一层」；选择器带着别的上下文的
  不算——类上下文（.x span）是提示条在不在这个上下文里看不出来；标签上下文（section span）判得出、够得着，这份用例没查（第三位评审者
  续审的口径答复：维持不查，理由分开写）；提示条根节点上不带 ! 的文字颜色工具类压不过样式里可读修饰类那条规则，不算。
  事件处理的属性（名字是 on… 开头的，onClick={…}）里写的整个不进去查——点了以后才跑，里面的元素渲染在别处；挂在从别的文件引入的
  组件上的、读不到定义的，也当事件处理不查。挂在本文件组件上、组件定义里在事件处理以外的地方取了这个名字的值的（渲染属性）
  不算事件处理，进去查——按名字找，不分作用域：解构出来的那个名字（{ onEmpty }）、换了名字的（{ onEmpty: show }——参数上、函数体里、
  类组件的 this.props 上、赋值的解构里的都一样，先用在后解构的也认得）、没解构的 props.onEmpty、写着的下标 props["onEmpty"]、类组件的
  this.props.onEmpty。分不清读没读这一个属性的也当它读了（宁可多报）：没解构的那个参数（props）整个交出去的（<Inner {...props} />、
  Object.values(props)）、下标不是写着的字符串的（props[key]）、解构时留着余下的（{ title, ...rest }）。只交给它自己的事件处理的、
  事件处理用的函数里才调用的，不算。别的属性里
  引用的本文件的函数、现写的函数（title={renderTitle}、icon={() => …}）进去查。本文件的变量、函数按名字找定义，不分作用域；根节点
  类名里拼进去的本文件枚举的成员，值是字符串的认得，不是的（数字、没写值的）认不出；经数组的 join 得来的认不出；+= 按名字对、
  不分作用域；接上去的那一段只算和用到这个名字的地方绑在同一处的（两边各往上找最近的一层声明了这个名字的函数作用域，是同一处才接；
  块不算作用域——同一个函数里块内外声明的同名变量当成同一个，宁可多报；分不清的——两边有一边找不到声明——不接）。事件处理用的函数一层层往下算：
  取得到名字的本文件函数，它的名字在它自己以外的地方全是在事件处理里用到的（事件处理的属性里现写的函数、已经算作事件处理用的函数里面），它就是
  事件处理用的，算到不再变为止；用到它的地方有一处不在事件处理里的（渲染的路上也调它——{fmt()}），不算。取不到名字的（三元里两支各写一个函数、
  立即执行的）不当作事件处理用的——里面用到 on… 还是当读了，宁可多报；在它自己以外一处都没用到名字的（没人调的、只在自己里面递归的）也不算。
  类组件的几种写法：赋值号右边直接写的函数按赋值号左边的名字叫（this.handleClick = () => …、obj.go = function () { … }）；找用到的地方时赋值号左边那一处不算
  （比较运算的左边 {go === undefined} 算用到）。取它的绑定副本、只是换个名字的，只有两种不算用到：绑回它自己身上（this.handleClick = this.handleClick.bind(this)）、
  交给一个新变量（const bound = go.bind(this)、const g = go，包着括号和 as 的也算）——新名字算这个函数的名字，别名套别名也算，算到不再增加为止。
  交给别的属性（this.aa = this.bb.bind(this)）、当参数传出去（setup(this.handleClick.bind(this))）、当场调的（go.bind(this)()）照旧算用到（认不清后来在哪儿用，照旧报）。
  解构换名字的（const { fire: f } = this）不算换名字——f 用到哪里看不见，照旧报。只在类组件的生命周期方法（componentDidMount 这些）里调到的方法，不算事件处理用的
  （它里面用 on… 写的字会报）。解构时留着余下的，只有从 props 上解构的才算分不清（参数上写的、函数体里
  等号右边是 props 的、this.props 的、嵌套着从 props 解出来的；从数组、别的对象上解构的不相干）。声明里的名字（参数名、变量名、函数名、属性名、类名、
  类型的名字、JSX 属性名）不算用到这个名字的地方。调用处上头的元素（页面自己那一层）带着 fill 的不查——那不是提示条组件带进来的。
  svg、g 上写 fill、stroke、fill-opacity、stroke-opacity、opacity 属性（fillOpacity 这种写法一样），里面放本文件组件画的字的也算：字写在这一层自己的 JSX 里的（text、tspan），
  和它里面用到的本文件组件、放着元素的常量、调本文件函数渲染出来的（<g fill="#8a8a8a"><DraftHint /></g>、{HINT_EL}、{renderHint()}）；里面画的是图标（path）的不算；
  字只写在它的事件处理属性里的不算（挂在本文件组件上的渲染属性 onDone={() => <text />}，定义里当值用了的，照常算画着字）。同一个本文件组件在 svg 外面、里面各用到一处的各算各的
  （定义里根节点是 g、定义里外面没有 svg 的，用在 svg 里就按 svg 里的判；用在 div 里的不算）。字写在自己 JSX 里面的那一层带的 fill-、stroke- 工具类、[fill-opacity:…]、
  [fill:…] 也算字的颜色和透明度（<g className="fill-[#67c23a]"><text /></g>）；只对着 SVG 的字算，fill-opacity-50 这种 Tailwind 4.3 里不生成样式的不算。
  标签上的 filter、mask 属性包着字的也算（<g filter="blur(2px)">、<text mask="url(#f)">）：filter 按滤镜那一套判（让字变淡、变糊的算，none、只加投影的不算，
  url(#f) 这种认不出的算），mask 设了就算、none 不算；取不到值的（写成变量）报认不出。方括号里的 [filter:none]、[filter:initial]、[filter:inherit] 和 filter="none"、
  filter="initial" 等于没设滤镜，不算。样式表和工具类里带 -webkit- 前缀的（-webkit-filter、-webkit-mask、-webkit-mask-image、-webkit-animation、-webkit-animation-name；
  [-webkit-filter:blur(2px)]、[-webkit-mask-image:…] 这些方括号属性）一样算；带前缀的属性名大小写不分（[-WEBKIT-mask-image:…]）——Tailwind 带前缀的这么写也生成样式；
  不带前缀的属性名写大了（[FILTER:…]、[MASK:…]、[OPACITY:.5]）Tailwind 不生成样式，这里照样认（宁可多报）。方括号里的滤镜先去掉 !important 再判（[filter:none!important] 不算，
  [filter:blur(2px)!important] 算），工具类里写空格用的下划线换回空格再认。样式表里 animation 和 animation-name（含 -webkit- 的）、mask 和 mask-image（含 -webkit- 的）各成一组，
  取文本上后写的那个（animation-name: none; animation: fade 1s 的动画是 fade，倒过来是 none），带 !important 的压过不带的。animate-[…] 方括号里的值按 animation 的值判：
  等于没设的不算（animate-[none]），别的算（animate-[fade_1s]、animate-[spin_1s_linear_infinite]）。

2026-12-08 十三次：
  · 第一次（提交 30b4ef6cf 的用例，5 条）：当时的 110 个里，指望挂的 73 个杀死 40、存活 33，等价的 37 个里误报 16。重写。
  · 第二次（提交 309b75e0c 的用例，6 条）：当时的 132 个全部通过。第二位评审者另外手写 101 个，又找出漏网和误报。再改。
  · 第三次：把那 101 个并进来（中间一版 7 条的用例，没有单独留记录）。
  · 第四次（8 条）：全量跑出 1 个「挂了但原因不对」（R01d：注释结尾紧挨右花括号、左花括号没挨着注释开头，被报成会吃掉规则）——
    自己改扫描时把「左花括号要紧挨着注释的开头」这个条件弄丢了；补回以后新加的校准样本又红一条（字符串里的左花括号紧挨着
    斜杠星号：「中间有没有别的字」把字符串里的斜杠星号当成真注释的开头）。按写法一条条认认不准，换成比结果，加第九条用例。
  · 第五次（9 条）：第二位评审者第二轮的 35 个（W 组）并进来——:nth-child(… of S) 套在 :is()、:not() 里，dangerouslySetInnerHTML、
    HTML 的 class、<style> 里的字面量这几处漏网。当时的 452 个：杀死 261、存活 0、原因不对 0；等价的 191 个全过。
  · 第六次：评审者第三、四轮的 22 个（T 组）并进来——8 个漏网（<link> 的地址里放着一段样式、memo(forwardRef(…))、
    memo(DraftHintInner)、类组件、{RECOVERY_HINT}、{DraftHint}、{renderHint()}、本文件组件里包着 children 的不是最外层那个），
    2 个误报（data-testid 里写着标签的类名、text-[color:revert-layer]）。切块、留着的注释记号那两段原来不认字符串外的反斜杠，一并改了
    （补了配对的样本）。当时的 485 个：杀死 279、存活 0、原因不对 0；等价的 206 个全过。
  · 第七次（提交 3b3831601 的用例，9 条）：自己照着补小字的另外几种写法 11 个（U 组的后一半），其中 6 个漏网（花括号里隔着 ||、
    包在空片里、放进 title 属性里的元素常量和本文件函数、条件表达式常量两种）。当时的 502 个：指望挂的 287 个全部杀死、
    存活 0、原因不对 0；等价的 215 个全过。
  · 第八次（第四版的用例，提交 4f1d1cdda，9 条）：第二位评审者第五、六轮的 98 个（B 组）并进来——对着第七次的用例，漏网 33 个
    （小字放在查表对象的属性上——{RECOVERY_NOTES.short}、title={TITLE_NODES.main}；先放进 let、在 if 的两支里各赋一次的，放进 state 里的；
    带 as const、as React.ReactNode、satisfies 的；调本文件函数得来的、jsx() 造出来的；本文件组件的 return 里放着元素常量的、
    用 map 从带色的常量生成一组的；花括号里是数组、是对象字面量取属性的；属性里写本文件对象上的方法——title={hintFactory.make()}，
    外面调别处导入的函数而元素就写在提示条这一段里——title={wrapTitle(<…/>)}；小字经属性展开塞进去，小字的类名经属性展开、
    或者后面另展开一个对象；<font color>、透明度；外面那层用 cloneElement 把带色的类名加到提示条上，用内联样式、样式表里的规则
    重新定义 --foreground，手写类在样式表里有给子孙设颜色的规则，用 jsx() 造元素，类名经属性展开；样式表里
    .b-alert-body span:not(.b-alert-title) { color } 这种对着提示条里面的规则；标签的属性名里用转义——col\or），
    误报 9 个（小字里调返回文字的函数——dayjs(…).format()、String(…)——，调本文件函数、它返回不带颜色的小字，
    提示条里用 map 列一组不带颜色的说明；外面那层组件里和提示条并排的元素；没用到标签的文件里，地址的文件名碰巧带着 b-tag）。
    自己照着补的 57 个对着第七次也漏了 27 个、误报 4 个。提交页那一条改成「顺着取值跟过去」：本文件里的定义（常量、函数、对象上的
    方法、数组的元素、赋值）按取值流过去的地方跟进去查，读不到的（调非本文件的函数、从别的文件引入的）不进去查也不报；外面
    几层只算包着 children 的；外面那层展开属性、内联样式和透明度、标签上写颜色、样式表里对着提示条里面的规则（含按标签选、
    带 :has() 条件的——条件成不成立算不出）这几处原先不拦，现在拦；花括号里展开本文件函数的返回值，从「进去查到」改成报认不出。
    双变异体按改写后的用例重配。当时的 705 个：指望挂的 402 个全部杀死、存活 0、原因不对 0；等价的 303 个全过
    （其中双变异体 118 个）。前几版用例对着当时的变异体各跑了多少，见上面每一条；对着现在的变异体，见记录文件。
  · 第九次（第五版第一次全量，9 条）：第三位评审者对着提交 4f1d1cdda 的用例（第四版）手写的 24 个（E 组）并进来——对着上一版，
    漏网 6 个（根节点类名里拼进去的三元、本文件函数的返回值——只看字面部分，静默漏；样式表规则里给根节点写透明度；
    小字包进 b-alert-ico 的容器；包着提示条的组件里 children 经 map 回调渲染；小字换成 SVG 的 text、fill 写浅色），
    误报 6 个（事件处理里的 document.createElement、外层组件里事件处理用的函数里的——被当成造元素；onClick 里写给别处
    渲染的元素被当成提示条里的；解构把同对象里别处用的带色节点拖进来；外面一层 opacity-100；组件的属性叫 color；类名是两个字面量
    用加号拼的）。改法：根节点类名拼出来的每一种结果都看（本文件的变量、函数、组件参数跟进去取，取不到的报认不出）；样式表里让
    根节点、正文容器、里面的元素变淡的规则也拦；图标的位置包着字、SVG 画的字自己设 fill、stroke 也拦；children 经函数、调用转了
    一道的按全部元素查；造元素的调用只认 React 的，事件处理的属性整个不进去查（外面几层组件里，事件处理用的函数里造的也不算）；
    解构对着字面量按项对；透明度等于不变的不算；color 属性只认小写标签名；字面量用加号拼的类名认得。属性里引用的本文件的函数
    （title={renderTitle}）原先不跟，这一版起跟（评审者的口径 14）。自己照着新规矩又补了 94 个（G 组），对着上一版
    漏了 27 个、误报 21 个。另配了反证 125 个（J 组）。
    第一次全量：全部 901 个，指望挂的 490 个杀死 488、存活 0、原因不对 2；等价的 411 个通过 408、误报 3。
  · 第十次（第五版定稿，9 条；没提交，送续审的那一份）：把那 5 个逐个核清。两处是指望跟着用例变：三元里字面量用加号拼的类名认得了
    （P13 改按「三元另一支没带色调类」）；对象里用方括号取一项、下标取不到值的（{RECOVERY_NOTES[kind]}）从进整个对象去查改成报认不出
    （B223 跟着改——进整个对象会把别的项也当成渲染出来的、报出来的行还不在提示条里）。三处是双变异体的配对过了时：D89、D109 原先配的
    B223 不再走那两行（取不到那一项就进取属性的那个对象的定义去查；值往外流里取属性的那一条），分别弄瞎这两行把 706 个源码变异体
    重跑一遍，只有 B227、B239c 两个变成通过，改配 B227；D129 弄瞎的那一句（children 放在属性里传给别的组件时标「分不清」）在用例里
    是多余的——接着往上走一步就是属性本身，照样落到「分不清」那一支——从用例里删掉，改成弄瞎通用那一支。用例另补一句口径
    （方括号下标取不到值的报认不出），逻辑没再动。当时的 901 个：指望挂的 490 个全部杀死、存活 0、原因不对 0；等价的 411 个全过
    （其中双变异体 168 个、反证 27 个）。
  · 第十一次（第六版草稿，9 条；没提交，送第三轮续审的那一份）：第五版交出去以后，第三位评审者对着它续审一轮：必改 2 条（都是根节点上的静默漏网——
    类名经 += 接上淡色类；根节点上展开属性注入 style），建议 7 条（on 开头的渲染属性全过；SVG 的字 fill 写在样式表的类里全过；
    .b-alert--readable 里 filter: drop-shadow(…) 误报；全查时报话仍说「外面包着的一层」；数字下标、枚举成员、数组 join 报认不出；
    b-alert-ico 里经空片包字全过），口径答复 2 条（带标签上下文的选择器维持不查、理由分开写；里面的内联样式一刀切维持）。
    逐条复现、先记红再改用例。改法：根节点类名之后经 += 接上去的那一段跟着取（接上去的取不到值的、种数超过 64 种的报认不出）；
    提示条根节点上展开属性报认不出；名字是 on 开头的属性，挂在本文件组件上、定义里把它当值用了的（渲染属性）进去查（读不到定义的
    仍当事件处理）；SVG 画的字带着的类在样式表里设了 fill、stroke 的也算（继承的，外面几层带着的类也算；currentColor、none 不算）；
    （渲染属性那一段的初版按写法枚举；自查时把用例里的行逐行弄瞎、把源码变异体重跑，查出一行多余（属性访问那一行——它匹配的节点，
    属性名那个标识符上一行也匹配），换了名字的解构只认 const … = props 一种（this.props 上的、赋值的、先用后解构的都漏），另有三种
    读不到名字、会静默放过的（整个交出去的、下标不是写着的字符串的、留着余下的）；改成按名字找、分不清的当它读了，补了 14 个样本；
    下面 L 组里名字带「换了名字」「整个 props」「下标」「余下」的就是。）
    滤镜按规范看参数（drop-shadow 和等于没有的不算；blur、brightness、contrast、saturate、hue-rotate 改了值的、grayscale/sepia/invert
    非零的、不认识的函数、url()、var() 算；不写参数的取缺省值）；全查时报话写明「全查」；数组按数字下标取一项认得（越界的、空着的、
    展开出来的报认不出）；根节点类名里拼进去的本文件枚举的成员，值是字符串的认得；图标位置里经空片包字也算。
    评审者的 14 个（E2 组，含评审者自己立的 2 个对照）对着第五版漏网 5 个、误报 4 个；
    自己照着新规矩补的 99 个（L 组：续审那批的对照 19 个、自查样本 80 个），对着第五版漏了 37 个、
    误报 10 个，现在都按预期。下面的全部 1056 个：指望挂的 585 个杀死 585、
    存活 0、原因不对 0；等价的 471 个通过 471、误报 0；
    双变异体 193 个、反证 44 个全如预期。

  · 第十二次（第八版定稿，9 条）：第六版交出去以后，第三位评审者又续审了四轮，加上自查，逐条复现、先记红再改用例。
    第三轮（对着第六版草稿）：必改 4 条（内联箭头转一道的事件处理用的函数；数组的余项；接到组件参数上的 +=；SVG 的字上写透明度属性），
    建议 3 条（不带上下文、只按标签选的规则给 SVG 的字设 fill；别的函数里同名的 +=；hue-rotate 转整数圈）——改出第七版草稿，评审者的 14 个并进来
    （RC 组），自己照新规矩补了 230 个（S 组头九批）；这一稿没有单独留全量记录。
    第四轮（对着第七版草稿）：必改 2 条（svg、g 用展示属性给本文件组件画的字上色、调透明度——静默漏网；类组件构造器参数上的解构余项——静默漏网），
    建议 3 条（样式表和工具类里 -webkit-mask-image、-webkit-animation 不认；animation 长写在前、简写在后时判反；animate-[none] 误报）——改出第八版的头一稿。
    评审者的 28 个并进来（RD 组），对着第七版漏网 7 个、误报 1 个，现在都按预期。
    第八版自己照同族补的（S 组后几批，到定稿共 149 个，含给每条新规矩配双变异体、反证时补的对照）：类组件的事件处理用的函数（构造器里把方法绑回自己、
    构造器里给属性赋箭头函数、类属性箭头函数——原先误报；换个名字、取绑定副本交给别处用的）；同一个本文件组件在 svg 外面、里面各用到一处的各算各的
    （自查配样本时发现的走查次序上的漏洞：头一遍从 svg 外面进过的定义，后来在 svg 里面用到时不带着 svg 再进一遍）；标签上的 filter、mask 属性；
    [filter:none] 被当成变淡；方括号属性名大小写不分、[filter:…] 带 !important 的（拿 Tailwind 4.3.0 实际编译对过）。
    第五轮（对着第八版的头一稿）：必改 0 条、建议 1 条（工具类 [-webkit-filter:blur(2px)] 不认）——改了；评审者的 22 个并进来（RE 组）。
    第六轮（小范围复核，对着第八版的第二稿）：必改 0 条、建议 0 条；15 个并进来（RF 组）。
    第七轮（自查删掉两处多余的判断以后的小范围复核）：必改 0 条、建议 0 条、口径答复 1 条（同意「一处都没用到的不算事件处理用的、当读多报」）；19 个并进来（RG 组）。19 个全按指望（挂 16、过 3）；另把删掉的两处原样放回去做了 10 个等价对照，逐条结果相同。
    自查（给第八版每条规矩配双变异体、反证——把用例里的行逐行弄瞎）这一轮查出的：两处多余的判断，弄瞎以后当时的 22 套样本（600 个）逐套结果不变，删了
    （readsProp 里 whole 的初值 ['this.props']——this.props 一直是 isWhole 按写法认的，这一项永远对不上；boundName 里「当场就调了的回 undefined」那一句——
    当场调的在 rebinding 里本来就不算）。另有两处不删：referencedName 里按元素认的那一支和标签名那个标识符重复，可 svgTextWithin 认 text、tspan 要用它；
    enteredInSvg 那一行只是少走重复的路。三条老的反证配对过时了，改配（J33：hue-rotate 改走整数圈那一段以后不经过 ratioOf；J46：原配的样本第八版起只算一轮就够；
    J56：第七版起 opacity-60 落在透明度那一条上）；新配的 J113 头一回配的样本也不成立（lastOf 那个条件三处，各有各的样本）。配双变异体时补了 8 个样本（S360–S367）：
    换了名字、取了绑定副本以后
    在渲染的路上用、原名只交给事件处理的四种——别名是这个名字唯一一处「外面用到」的，把规矩弄瞎以后一处都用不到，这个函数照样不算事件处理用的，看不出那条规矩。
    定稿上的全量（1673 个）：指望挂的 931 个杀死 931、存活 0、原因不对 0；等价的 742 个通过 740、误报 2（G42、G46，见第十三次）；双变异体 270 个、反证 117 个。
  · 第十三次（定稿修订稿，9 条）：第七轮过了以后，拿 1673 个变异体对定稿跑了一遍全量：存活 0、红的原因不对 0，可等价的里面 2 个挂了——G42、G46，
    都是只淡图标的规则（.b-alert-ico { opacity: .5 }）。查到的原因：第七版补「里面的元素带着的类」那一条时，把图标那个位置的类也记了进去；
    按选择器找的那一路一直是把图标和短标题跳过的。改了一行（图标的类不记），另配 12 个样本（S368–S379）、3 个双变异体（D297–D299）、1 个反证（J118）。
    同一份脚本对着定稿（v8h）重放 G40–G49、S360–S379 这 30 个：误报 7 个（G42、G46、S368–S372）；对着改了一行的修订稿（v8i）重放：全如预期。
    第八轮（对着改了一行的修订稿）：必改 1 条——图标那个位置的类不记以后，图标位置放自闭合的本文件组件（<span className="b-alert-ico"><IcoTxt /></span>）、
    children 属性（children="提示"）的两种写法漏网（第七版到定稿是靠「里面的元素带着的类」那一路顺带拦下的，例外一开就漏）。改：children 属性的检查挪到
    开标签判定前面；自闭合子节点查本文件定义，定义里渲染文字才算包着字。自己另配 16 个正反例（S380–S395）。建议 1 条（.b-alert-ico > svg 这类挂在图标下面的
    规则照拦）按口径保留：只免选择器最后一段落在图标上的那一条，挂在图标下面的认不清、照拦（多报）。第九轮（对着修完的稿）：必改 1 条——return 里调认不出的
    函数（return String(p.n)）和类组件 this.t() 渲染出字漏网。改：类组件 this.×× 按类成员解析（方法、属性初始值、getter），认不出的调用在 return 位置保守算字。
    第十轮（终审）：必改 0 条、建议 1 条——裸子类继承基类 render（class IcoSub extends IcoBase {}）的认不出，文件头写明，不改代码。
    评审者的样本并进来：RH 24 个、RI 27 个、RJ 13 个；自己补的：第十七批 12 个（S368–S379）、第十八批 16 个（S380–S395）、
    第十九批 2 个（S396–S397）。配对：双变异体 D297–D307、反证 J118–J125。
    下面的全部 1786 个：指望挂的 998 个杀死 998、存活 0、原因不对 0；
    等价的 788 个通过 788、误报 0；双变异体 283 个、反证 125 个全如预期。

用法：python3 -I -B 变异自查脚本.py [编号前缀...] [--test-at <提交号> | --test-file <用例文件>] [--app <门户目录>] [--root <镜像目录>]
      --test-at：用例换成那个提交里的那一份（工作区的用例不动），只分「挂没挂」、不跑 D、J、Z 组和改用例清单本身的几个
      --test-file：用例换成指定的那一份文件（还没提交的草稿），其余同上——用来复跑前几版的数字。
      --app、--root：改源码的副本从哪个门户目录拷、镜像放在哪（默认工作区的供应商门户、/tmp/136i-mut；
      --root 只许是 /tmp/136i-mut 或 /tmp/136i-mut-开头，并行跑几份时用）。
"""
import os
import pathlib
import re
import shutil
import subprocess
import sys

REPO = pathlib.Path("/home/asus/桌面/ERP")
WORKSPACE_APP = REPO / "water-erp/apps/supplier-portal-next"
ROOT = pathlib.Path("/tmp/136i-mut")


def check_roots():
    """只动 /tmp/136i-mut（或 - 后缀）下面的镜像；源码副本从带 bids.css 的那个门户目录拷"""
    assert re.match(r"^/tmp/136i-mut[A-Za-z0-9_-]*$", str(ROOT)), f"镜像目录只许在 /tmp/136i-mut 下：{ROOT}"
    assert (WORKSPACE_APP / "src" / "styles" / "pages" / "bids.css").is_file(), f"这个目录不像供应商门户：{WORKSPACE_APP}"


check_roots()
PRISTINE, WORK = ROOT / "pristine", ROOT / "work"
TEST = "src/components/__tests__/bid-tag-readability.test.tsx"

BIDS = "src/styles/pages/bids.css"
GLOBAL = "src/app/globals.css"
SHARED = "src/styles/pages/shared.css"
DETAIL = "src/app/(main)/bids/[id]/page.tsx"
CLAR = "src/app/(main)/bids/[id]/clarifications/page.tsx"
MYBIDS = "src/app/(main)/my-bids/page.tsx"
SUBMIT = "src/app/(main)/bids/[id]/submit/page.tsx"
CARD = "src/components/tender-clarification-card.tsx"
PROBE = "src/components/__probe-tags.tsx"
PROBE_NOTE = "src/components/__probe-note.tsx"
NOTE_FILE = "src/components/tag-align-note.tsx"
ANCHOR_FILE = "src/components/tag-anchor.ts"
BID_TAG_FILE = "src/components/bid-status-tag.tsx"
NEW_JSX = "src/components/new-tag.jsx"
NEW_JS = "src/components/new-tag.js"
HELPER = "src/lib/__tests__/helpers/strip-comments.ts"

TS1 = "样式：给标签设文字颜色的只有基础类那一条"
TS2 = "样式：四个色调的变体各有规则"
TP3 = "页面：标签都带着色调的变体类"
TP4 = "页面：标签的类名直接写在标签的 className 上"
TP5 = "清单没有漏"
TH6 = "提交页：草稿恢复提示条里的文字不带自己的颜色"
TA7 = "提交页：小字继承的是提示条根节点的文字色"
TC8 = "校准：共用的去注释"
TZ9 = "校准：样式表原文里会被共用的去注释"
A = "AssertionError"  # 断言挂的（「读不了」也是断言报的）
等价 = "等价"
APPEND = "<<追加到文件末尾>>"
NEW = None
MOVE = "<<挪走>>"
N_TESTS = 9  # 这份用例的条数：原样对照、等价变异体都要跑完这么多条


# ── 改坏源码用的几段原文 ──
C_BASE_COLOR = "  color: var(--foreground);\n}\n"
C_INFO = ".b-tag--info    { background: #f4f4f5; border-color: #e9e9eb; }\n"
C_WARN = ".b-tag--warning { background: #fdf6ec; border-color: #faecd8; }\n"
C_SUCC = ".b-tag--success { background: #f0f9eb; border-color: #e1f3d8; }\n"
C_DANGER = ".b-tag--danger  { background: #fef0f0; border-color: #fde2e2; }\n"

A_INFO = ".b-alert--info    { background: #f4f4f5; color: #909399; }\n"
A_INFO_TITLE = ".b-alert--info .b-alert-title, .b-alert--info .b-alert-ico { color: #909399; }\n"
A_WARN = ".b-alert--warning { background: #fdf6ec; color: #e6a23c; }\n"
A_SUCC = ".b-alert--success { background: #f0f9eb; color: #67c23a; }\n"
A_READABLE = ".b-alert--readable { color: var(--foreground); }\n"

P_DETAIL_TERNARY = '`b-tag ${c.type === "question" ? "b-tag--info" : "b-tag--warning"}`'
P_MYBIDS_TERNARY = '`b-tag ${row.receiptSignature ? "b-tag--success" : "b-tag--warning"}`'
P_SUBMIT_TERNARY = '`b-tag ${existingSubmission.status === "submitted" ? "b-tag--success" : "b-tag--info"}`'
P_CLAR_TERNARY = '`b-tag ${c.status === "待回复" ? "b-tag--warning" : "b-tag--success"}`'
P_CARD_INFO = '<span className="b-tag b-tag--info">{q.supplierName}</span>'
P_SIGNED = '<span className="b-tag b-tag--success">已电子签名</span>'
H_TEXT = "草稿仅含报价等文字信息，标书文件需重新选择"
H_SPAN = '<span className="text-xs">' + H_TEXT + "</span>"
H_WRAP = (
    '<div className="flex flex-wrap items-center gap-3">\n'
    '                    <SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>'
)
H_DISCARD = '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>'
H_ALERT = (
    "                >\n"
    '                  <div className="flex flex-wrap items-center gap-3">\n'
    '                    <SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>\n'
    '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n'
    "                    {/* 小字不带弱化的辅助色（本地票 136i）：绿色底上只有 3.66:1，继承提示条的常规文字色 */}\n"
    '                    <span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n'
    "                  </div>\n"
    "                </BAlert>\n"
)
H_ALERT_SELFCLOSED = "                />\n"
H_SHOW = "              {showRecovery && (\n                <BAlert\n"
H_SHOW_WRAPPED = '              {showRecovery && (\n                <div className="text-[var(--fg-3)]">\n                <BAlert\n'
H_END = "                </BAlert>\n              )}\n              {sccaReason"
H_END_WRAPPED = "                </BAlert>\n                </div>\n              )}\n              {sccaReason"
C_BASE_OPEN = ".b-tag {\n  display: inline-flex; align-items: center; height: 24px; padding: 0 9px;\n"
# 标签的五条规则整段（基础类 + 四个变体）
TAG_RULES = (
    ".b-tag {\n"
    "  display: inline-flex; align-items: center; height: 24px; padding: 0 9px;\n"
    "  border-radius: 4px; font-size: 12px; font-weight: 600; line-height: 1;\n"
    "  border: 1px solid transparent; white-space: nowrap;\n"
    "  color: var(--foreground);\n"
    "}\n"
    ".b-tag--info    { background: #f4f4f5; border-color: #e9e9eb; }\n"
    ".b-tag--warning { background: #fdf6ec; border-color: #faecd8; }\n"
    ".b-tag--success { background: #f0f9eb; border-color: #e1f3d8; }\n"
    ".b-tag--danger  { background: #fef0f0; border-color: #fde2e2; }\n"
)
# 四个变体改成 CSS 嵌套写在基础类里
NESTED_TONES = (
    "  color: var(--foreground);\n"
    "  &--info    { background: #f4f4f5; border-color: #e9e9eb; }\n"
    "  &--warning { background: #fdf6ec; border-color: #faecd8; }\n"
    "  &--success { background: #f0f9eb; border-color: #e1f3d8; }\n"
    "  &--danger  { background: #fef0f0; border-color: #fde2e2; }\n"
    "}\n"
)
H_ALERT_CN = 'title={`检测到本地草稿${recoveryTs ? "（" + dayjs(recoveryTs).format("HH:mm") + "）" : ""}，是否恢复？`}'
# 草稿恢复提示条（成功色调那一条）的 className 那一行，连同下一行的标题
H_SUCCESS_CN = 'className="mb-5"\n' + " " * 18 + H_ALERT_CN
H_BODY = '<div className="b-alert-body">'
# 提示条组件根节点的开标签（类名是模板串）；root_tail 往模板串最后一段字面（反引号前面）加一个类
H_ROOT_OPEN = '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>'
H_DRAFT_FN = "/** el-alert 的原生等价（EP 四色调 + show-icon） */\n"
H_DRAFT_NEW = (
    "function DraftHint() {\n"
    '  return <span className="text-xs text-[var(--fg-3)]">草稿仅含报价等文字信息，标书文件需重新选择</span>;\n'
    "}\n\n"
)
# 用例里文件清单的末尾；往清单里加一个文件的三种写法（按路径排序后的位置）
LIST_END = "  'components/tender-clarification-card.tsx',\n];\n"
ADD_LIST_NOTE = "  'components/tag-align-note.tsx',\n" + LIST_END
ADD_LIST_ANCHOR = "  'components/tag-anchor.ts',\n" + LIST_END
ADD_LIST_BID = "  'components/bid-status-tag.tsx',\n" + LIST_END


def wrap_mid(mid, cls, expect):
    """草稿恢复提示条外面再包一层 div（带给定的类名）：回一个变异体"""
    return (mid, [(SUBMIT, H_SHOW, '              {showRecovery && (\n                <div className="' + cls + '">\n                <BAlert\n'), (SUBMIT, H_END, H_END_WRAPPED)], None, None, expect)


def span(cls):
    """详情页那个标签，className 写成别的样子"""
    return '<span className=' + cls + '>已电子签名</span>'


def root_tail(cls):
    """提示条组件根节点的类名模板串里，最后一段字面（反引号前面）加上一个类"""
    return H_ROOT_OPEN.replace('""}`}>', '""} ' + cls + '`}>')



def hint(cls):
    """提交页那一句小字，换成给定的类名"""
    return '<span className="' + cls + '">' + H_TEXT + "</span>"


# 第二位评审者第二轮（W 组）用到的几段原文
W_BASE_TAIL = "  border: 1px solid transparent; white-space: nowrap;\n  color: var(--foreground);\n}\n"
W_READABLE_TAIL = ".b-alert--readable .b-alert-title { color: var(--foreground); }\n"
W_P_DANGER = '<span className="b-tag b-tag--danger">重验签未通过（存档与签名不符）</span>'
W_REACT_IMPORT = 'import { Suspense, useEffect, useRef, useState } from "react";'


# 第五轮（V 组）用到的几段原文
GLOBALS = "src/app/globals.css"
MYBIDS = "src/app/(main)/my-bids/page.tsx"
V_MYBIDS_OPEN = '<span className={`b-tag ${row.receiptSignature ? "b-tag--success" : "b-tag--warning"}`}>'
V_USAGE_CN = 'className="mb-5"\n                  title={`检测到本地草稿'


def wrap_tags(open_tag, close_tag):
    """草稿恢复提示条外面再包一层（给定的开标签、闭标签）：回改动清单"""
    return [(SUBMIT, H_SHOW, "              {showRecovery && (\n                " + open_tag + "\n                <BAlert\n"), (SUBMIT, H_END, "                </BAlert>\n                " + close_tag + "\n              )}\n              {sccaReason")]
# 第十轮（B 组：第二位评审者第五批）用到的几段原文和小工具
B_HERO = 'import { SpPageHero } from "@/components/sp-page-hero";'
B_ACCEPT = "  function acceptRecovery() {"
B_TITLE = " " * 18 + H_ALERT_CN + "\n"
B_GRAY = '<span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>"
B_PLAIN = '<span className="text-xs">' + H_TEXT + "</span>"
B_PLAIN2 = '<span className="text-xs">标题</span>'  # 对照用的：不带颜色、和原来那一句小字不是同一串字
B_TITLE_GRAY = '<span className="text-[var(--fg-3)]">检测到本地草稿，是否恢复？</span>'
B_JSX_IMPORT = (SUBMIT, W_REACT_IMPORT, W_REACT_IMPORT + '\nimport { jsx } from "react/jsx-runtime";')
B_BLOCK = H_SHOW + '                  type="success"\n                  ' + H_SUCCESS_CN + "\n" + H_ALERT  # 提示条整段（从 showRecovery 那一行到 </BAlert>）
K_COL = [(TH6, A, "不带自己的文字颜色")]  # 提示条里面的元素带自己的文字颜色（外层够得着的、样式表的规则也记在这条里）
K_UNK = [(TH6, A, "写法认不出")]  # 类名、写法认不出
K_HAND = [(TH6, A, "不用自带文字颜色的手写类")]
K_DIM = [(TH6, A, "不带透明度")]
K_RULE = [(TH6, A, "只许对着短标题和图标")]
K_LOST = [(TH6, A, "没找到提示条组件")]  # 提示条整个挪进本文件的组件：调用处那一层不是提示条组件自己——找不到，停下来要人看


def top(code):
    """模块级、放在 BAlert 的定义前面"""
    return (SUBMIT, H_DRAFT_FN, code + "\n\n" + H_DRAFT_FN)


def inner(code):
    """页面组件里面、放在 acceptRecovery 前面"""
    return (SUBMIT, B_ACCEPT, code + "\n" + B_ACCEPT)


def react(*names):
    return (SUBMIT, W_REACT_IMPORT, "import { " + ", ".join(names) + ', Suspense, useEffect, useRef, useState } from "react";')


def new_file(path, body):
    return (path, None, body)
# 第十一轮（E、G、J 三组）用到的几段原文、期望和要弄瞎的原文：第三位评审者对着 4f1d1cdda 的增量评审 24 个（E 组，他的编号 M1b、M1c、M5、F3、F3b、# B7、F1、M6、M2、M3、F5、F8、C1、M7、F7、X1–X4、O1、O2、S1、S2 照原号记在注释里），和自己照第五版的新规矩补的（G 组）
E_ACCEPT = '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>'
E_STATE = "  const [showRecovery, setShowRecovery] = useState(false);\n"
E_TIP_STATE = E_STATE + "  const [restoredTip, setRestoredTip] = useState<any>(null);\n"
E_DIM_EM = '<em className="text-foreground/60">已丢弃</em>'
E_TIP = '<span className="text-foreground/60">已按本地草稿恢复报价</span>'
E_COPY = 'const RECOVERY_COPY = {\n  note: "草稿仅含报价等文字信息，标书文件需重新选择",\n  restoredTip: ' + E_TIP + ",\n};\n"
E_INNER = "function BidSubmitInner() {"
E_READABLE = ".b-alert--readable { color: var(--foreground); }\n"
K_INLINE = [(TH6, A, "不写内联样式")]
K_DIMRULE = [(TH6, A, "样式表里不设透明度、滤镜让提示条根节点")]
K_DIMOUTER = [(TH6, A, "样式表里不设透明度、滤镜让外面包着的几层")]
K_KEEP = [(TH6, A, "放进图标的位置")]
K_INSIDE = [(TH6, A, "根节点上，给里面的元素设颜色")]
# 反证（J 组）要弄瞎的原文：都是第五版用例里让某个对照样本通过、或者让某个漏网样本挂掉的那一行
T_ROOT_STRINGS = "    const outcomes = stringsOf(init, 0);\n"
T_ROOT_STRINGS_OFF = "    const outcomes = literalParts(init);\n"
T_ROOT_UNK = "      unknown.push(line);\n      unknownWhy.push("
T_ROOT_UNK_OFF = "      unknownWhy.push("
T_ROOT_INSIDE = "      const inside = classes.filter((c) => reachesInside(c));\n"
T_ROOT_INSIDE_OFF = "      const inside: string[] = [];\n"
T_HANDLER = "    if (holding && HANDLER_ATTR.test(holding.name.getText(sf))) return;\n"
T_HANDLER_OFF = "    if (holding && false) return;\n"
T_FN_LITERAL = "      const inner = positionOf(sf, node) === 'attr' ? 'render' : realm;\n      ts.forEachChild(node, (child) => visit(child, inner));\n"
T_FN_LITERAL_OFF = "      if (positionOf(sf, node) === 'attr') return;\n      const inner = realm;\n      ts.forEachChild(node, (child) => visit(child, inner));\n"
T_OPAQUE = "    if (m[4] !== undefined ? value === '100' : OPAQUE_ARBITRARY.test(value)) continue;\n"
T_OPAQUE_OFF = "    if (false) continue;\n"
T_HOST_OFF = "    if (tag.toLowerCase() === 'font' || attributeNamed(node, 'color')) unknown.push(line);\n"
T_DESTRUCT = "        bind(el.name, target ?? init);\n      }\n      return;\n"
T_DESTRUCT_OFF = "        bind(el.name, init);\n      }\n      return;\n"
T_MAKERS = "const MAKERS = /^(?:React\\.)?(?:_?jsxs?|createElement|cloneElement)$/;\n"
T_MAKERS_OFF = "const MAKERS = /(?:^|\\.)(?:_?jsxs?|createElement|cloneElement)$/;\n"
T_PLUS = "    return left.flatMap((a) => right.map((b) => (a === null || b === null ? null : a + b)));\n"
T_PLUS_OFF = "    return [null];\n"
T_ENVELOPE_OTHER = "        other = true;\n        break;\n      }\n    }\n"
T_ENVELOPE_OTHER_OFF = "        break;\n      }\n    }\n"
T_KEEPER = "    if (keepers.has('b-alert-ico') && iconKeeperWrapsText(node)) handwritten.push("
T_KEEPER_OFF = "    if (keepers.has('b-alert-ico') && false) handwritten.push("
T_SVG = "    const paints = tag === 'text' || tag === 'tspan' || ((tag === 'svg' || tag === 'g') && svgTextWithin(node));\n"
T_SVG_OFF = "    const paints = false;\n"
T_DIMRULE = "  return { file, head: block.head, line: block.line, opacity, filter, important: false, depth: block.depth };\n"
T_DIMRULE_OFF = "  return undefined;\n"
T_DIMOUTER = "        if (rule) {\n          out.push(rule);\n          break;\n        }\n      }\n    }\n  }\n  return out;\n}\n\ntest("
T_DIMOUTER_OFF = "        if (rule) {\n          break;\n        }\n      }\n    }\n  }\n  return out;\n}\n\ntest("
T_MAKERSIN = "      if (ts.isCallExpression(node) && MAKERS.test(node.expression.getText(sf)) && !inHandler(node)) unknown.push(lineOf(sf, node));\n"
T_MAKERSIN_OFF = "      if (ts.isCallExpression(node) && MAKERS.test(node.expression.getText(sf))) unknown.push(lineOf(sf, node));\n"
T_INDEX = "      if (ts.isElementAccessExpression(node) && literals.length) {\n"
T_INDEX_OFF = "      if (false) {\n"
# 双变异体（D144 起）要弄瞎的原文：都是第五版用例里「要报」的规矩
T_FILTER = "      if (alpha && !/^(?:1(?:\\.0*)?|100%)$/.test(alpha[1])) out.push(raw);\n"
T_FILTER_OFF = "      if (false) out.push(raw);\n"
T_DESTRUCT_ALL_OFF = "        bind(el.name, undefined);\n      }\n      return;\n"
T_PAINT = "      const paint = paints ? paintClasses(outcome) : [];\n"
T_PAINT_OFF = "      const paint: string[] = [];\n"
T_INDEX_ENTER = "        for (const m of members) if (m) enter(m, place);\n"
T_INDEX_ENTER_OFF = "        void members;\n"
T_INDEX_UNK = "          unknown.push(line);\n          return;\n        }\n        for (const m of members)"
T_INDEX_UNK_OFF = "          return;\n        }\n        for (const m of members)"
# 反证（J 组）：把「不报」的那一处放开
T_ENVELOPE_ALL = "      checkOuterTree(def, new Set<ts.Node>());\n"
T_SVG_ALL = "    const paints = true;\n"
T_KEEPER_ALL = "    if (keepers.has('b-alert-ico') && true) handwritten.push("
T_KEEPER_SKIP = "      if (own === null || own.some((c) => ALERT_TONE_KEEPERS.includes(c))) continue;"
T_KEEPER_SKIP_OFF = "      if (own === null) continue;"
T_DIM_OPAQUE = "  if ((opacity === undefined || OPAQUE_ARBITRARY.test(opacity)) && (filter === undefined || NOTHING.test(filter))) return undefined;\n"
T_DIM_OPAQUE_OFF = "  if (opacity === undefined && filter === undefined) return undefined;\n"
T_CURRENT = "        if (ts.isStringLiteral(value) && (NOTHING.test(value.text.trim()) || CURRENT_COLOR.test(value.text.trim()))) continue;\n"
T_CURRENT_OFF = "        if (ts.isStringLiteral(value) && NOTHING.test(value.text.trim())) continue;\n"
T_PAINT_CURRENT = "    return /^(?:fill|stroke)-/.test(utility) && !/^(?:fill|stroke)-(?:current|inherit|transparent|none)$/.test(utility);\n"
T_PAINT_CURRENT_OFF = "    return /^(?:fill|stroke)-/.test(utility) && !/^(?:fill|stroke)-(?:inherit|transparent|none)$/.test(utility);\n"
T_ROOT_IMPORTANT = "      const forced = textColorClasses(outcome, true);\n      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}`);\n"
T_ROOT_IMPORTANT_OFF = "      const forced = textColorClasses(outcome);\n      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}`);\n"
T_HOLD_EXPR = "    if (p && ts.isJsxExpression(p) && p.parent !== undefined && ts.isJsxAttribute(p.parent)) return p.parent;\n"
T_HOLD_EXPR_OFF = "    if (false) return p.parent;\n"
T_HOLD_ATTR = "    if (p && ts.isJsxAttribute(p)) return p;\n"
T_HOLD_ATTR_OFF = "    if (false) return p;\n"
T_HANDLER_NAMED = "        const named = (ts.isVariableDeclaration(up.parent) || ts.isPropertyDeclaration(up.parent)) && ts.isIdentifier(up.parent.name) ? up.parent.name : ts.isFunctionDeclaration(up) ? up.name : ts.isMethodDeclaration(up) && ts.isIdentifier(up.name) ? up.name : undefined;\n"
T_HANDLER_NAMED_OFF = "        const named = ts.isVariableDeclaration(up.parent) && ts.isIdentifier(up.parent.name) ? up.parent.name : ts.isFunctionDeclaration(up) ? up.name : undefined;\n"
T_HANDLER_THIS = "        const named = value && ts.isIdentifier(value) ? value.text : value && ts.isPropertyAccessExpression(value) && value.expression.kind === ts.SyntaxKind.ThisKeyword ? value.name.text : undefined;\n"
T_HANDLER_THIS_OFF = "        const named = value && ts.isIdentifier(value) ? value.text : undefined;\n"

# ── 第十三轮（第六版用例）要弄瞎的原文：由 gen-blinds-v17.py 从第六版用例里按锚点抄出来，不手抄 ──
# 分两段：前一段是第六版用例里原文改了的那几行（名字不变——D 组、J 组里引用的不用改；在这里重新赋值，盖过前面那份）；
# 后一段是第六版新规矩要弄瞎的原文。「_OFF」是弄瞎以后的写法（T_ENVELOPE 除外——它的沿用前面那份）。

# 事件处理的属性整个不进去查（第六版：本文件组件当值用的渲染属性除外）
T_HANDLER = '    if (holding && HANDLER_ATTR.test(holding.name.getText(sf)) && !renderPropOf(holding)) return;\n'
T_HANDLER_OFF = '    if (holding && false) return;\n'

T_HANDLER_V5 = '    if (holding && HANDLER_ATTR.test(holding.name.getText(sf))) return;\n'  # 上一行弄瞎回第五版：名字是 on 开头的属性一律当事件处理、不进去查

# 工具类里的滤镜让字变淡、变糊的也算透明度
T_FILTER = "      if (filterDims(filter[1].replace(/_/g, ' '))) out.push(raw);\n"
T_FILTER_OFF = '      if (false) out.push(raw);\n'

# 工具类里的下划线换回空格再认（[filter:drop-shadow(0_1px_…)]）
T_FILTER_SPACE = "      if (filterDims(filter[1].replace(/_/g, ' '))) out.push(raw);\n"
T_FILTER_SPACE_OFF = '      if (filterDims(filter[1])) out.push(raw);\n'

# 样式表里的透明度等于没变的、滤镜等于没有的不算
T_DIM_OPAQUE = '  if ((opacity === undefined || OPAQUE_ARBITRARY.test(opacity)) && (filter === undefined || NOTHING.test(filter) || !filterDims(filter))) return undefined;\n'
T_DIM_OPAQUE_OFF = '  if (opacity === undefined && filter === undefined) return undefined;\n'

T_DIMRULE_ANYFILTER = '  if ((opacity === undefined || OPAQUE_ARBITRARY.test(opacity)) && (filter === undefined || NOTHING.test(filter))) return undefined;\n'  # 上一行弄瞎回第五版：滤镜写了就算变淡（drop-shadow(…)、blur(0) 也算）

# 提示条根节点上展开属性（带进来什么看不见）→ 报认不出
T_ROOT_SPREAD = '    if (alertRoot.attributes.properties.some(ts.isJsxSpreadAttribute)) {\n'
T_ROOT_SPREAD_OFF = '    if (false) {\n'

# 提示条根节点的类名里有一段取不到值 → 报认不出
T_ROOT_UNK = '      unknown.push(line);\n      unknownWhy.push(`第 ${line} 行 className 里有一段取不到值（${init.getText(sf).slice(0, 60)}）`);\n'
T_ROOT_UNK_OFF = '      unknownWhy.push(`第 ${line} 行 className 里有一段取不到值（${init.getText(sf).slice(0, 60)}）`);\n'

# 根节点类名：之后又用 += 往上接了字的（收集）
T_APPEND_COLLECT = '    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isIdentifier(node.left)) {\n'
T_APPEND_COLLECT_OFF = '    if (false) {\n'

# 根节点类名：接上去的那一段跟着取（逐句）
T_APPEND_LOOP = '      for (const append of appends.get(expr.text) ?? []) {\n'
T_APPEND_LOOP_OFF = '      for (const append of []) {\n'

# 根节点类名：接上去的那一段的值
T_APPEND_TAIL = '        const tail = out && stringsOf(append.right, depth + 1);\n'
T_APPEND_TAIL_OFF = '        const tail = out ? [""] : undefined;\n'

# 根节点类名：拼进去的本文件枚举成员的值
T_ENUM_MEMBER = '      if (member !== undefined) return [member];\n'
T_ENUM_MEMBER_OFF = '      if (false) return [member];\n'

# 名字是 on 开头的属性：本文件组件的定义里当值用了（渲染属性）才进去查
T_RENDERPROP_ANSWER = '    const answer = holder !== undefined && isElement(holder) && (definitions.get(holder.tagName.getText(sf)) ?? []).some((def) => readsProp(def, attr.name.getText(sf)));\n'
T_RENDERPROP_ANSWER_OFF = '    const answer = false && (definitions.get(holder.tagName.getText(sf)) ?? []).some((def) => readsProp(def, attr.name.getText(sf)));\n'

# 定义里用到了这个参数（解构出来的名字）
T_READS_BOUND = '      if (ts.isIdentifier(node) && bound.has(node.text) && !isName(node) && !inHandler(node)) found = true;\n'
T_READS_BOUND_OFF = '      if (ts.isIdentifier(node) && false) found = true;\n'

T_READS_BOUND_ALL = '      if (ts.isIdentifier(node) && bound.has(node.text) && !isName(node)) found = true;\n'  # 上一行：事件处理用的函数里才调用的不算用到

# 定义里各处解构出来换了名字的先记下（参数上、函数体里、this.props 上、赋值的解构里的）
T_READS_COLLECT = '      if (ts.isObjectBindingPattern(node)) bind(node);\n'
T_READS_COLLECT_OFF = '      if (false) bind(node);\n'

# 解构时留着余下的（{ title, ...rest }）：分不清，当它读了
T_READS_REST = '      else if (ts.isBindingElement(node) && node.dotDotDotToken !== undefined) rest = true;\n'
T_READS_REST_OFF = '      else if (ts.isBindingElement(node) && node.dotDotDotToken !== undefined) rest = false;\n'

# 下标是写着的字符串的 props["onEmpty"]
T_READS_KEY = '      else if (ts.isElementAccessExpression(node) && isWhole(node.expression) && node.argumentExpression !== undefined && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === name && !inHandler(node)) found = true;\n'
T_READS_KEY_OFF = '      else if (ts.isElementAccessExpression(node) && isWhole(node.expression) && node.argumentExpression !== undefined && false && !inHandler(node)) found = true;\n'

T_READS_KEY_ALL = '      else if (ts.isElementAccessExpression(node) && isWhole(node.expression) && node.argumentExpression !== undefined && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === name) found = true;\n'  # 上一行：事件处理里的不算

# 整个交出去的（{...props}、Object.values(props)）、下标不是写着的字符串的（props[key]）：分不清，当它读了
T_READS_ESCAPE = '      else if (isWhole(node) && !isName(node) && !memberOf(node) && !inHandler(node)) found = true;\n'
T_READS_ESCAPE_OFF = '      else if (false) found = true;\n'

T_READS_ESCAPE_ALL = '      else if (isWhole(node) && !isName(node) && !memberOf(node)) found = true;\n'  # 上一行：事件处理里的不算

# 解构出来换了名字的（{ onEmpty: show }）也认
T_READS_RENAME = '        if (prop && (ts.isIdentifier(prop) || ts.isStringLiteralLike(prop)) && prop.text === name && ts.isIdentifier(el.name)) bound.add(el.name.text);\n'
T_READS_RENAME_OFF = '        if (prop && (ts.isIdentifier(prop) || ts.isStringLiteralLike(prop)) && prop.text === name && el.name.text === name && ts.isIdentifier(el.name)) bound.add(el.name.text);\n'

# SVG 画的字带着的手写类，样式表里给它设了 fill、stroke 的也算字的颜色
T_PAINTRULES_PUSH = '    // 样式表里给它设了 fill、stroke 的：也是字的颜色\n    if (paints) {\n'
T_PAINTRULES_PUSH_OFF = '    // 样式表里给它设了 fill、stroke 的：也是字的颜色\n    if (false) {\n'

# fill、stroke 是继承的：外面几层带着的类也算
T_PAINT_INHERIT = '        if (opening) for (const outcome of classNamesOf(sf, opening, new Set())) if (outcome !== null) outcome.split(/\\s+/).forEach((c) => inherited.add(c));\n'
T_PAINT_INHERIT_OFF = '        if (false) for (const outcome of classNamesOf(sf, opening, new Set())) if (outcome !== null) outcome.split(/\\s+/).forEach((c) => inherited.add(c));\n'

# 样式表规则里的 stroke 也算
T_PAINTRULES_PROPS = "    const paints = ['fill', 'stroke'].filter((name) => {\n"
T_PAINTRULES_PROPS_OFF = "    const paints = ['fill'].filter((name) => {\n"

# 规则的选择器里得有字带着的类
T_PAINTRULES_SELECT = "    if (block.head.startsWith('@') || !byComma(block.head).some((part) => (ownClasses(subjectOf(part)) ?? []).some((c) => classes.has(c)))) continue;\n"
T_PAINTRULES_SELECT_OFF = "    if (block.head.startsWith('@')) continue;\n"

# 样式表里 fill: currentColor 的不算（跟着外面用的）
T_PAINTRULES_CURRENT = '      return value !== undefined && !NOTHING.test(value) && !CURRENT_COLOR.test(value);\n'
T_PAINTRULES_CURRENT_OFF = '      return value !== undefined && !NOTHING.test(value);\n'

# 样式表里 fill: none 的不算
T_PAINTRULES_NOTHING = '      return value !== undefined && !NOTHING.test(value) && !CURRENT_COLOR.test(value);\n'
T_PAINTRULES_NOTHING_OFF = '      return value !== undefined && !CURRENT_COLOR.test(value);\n'

# 滤镜的参数认出来了、数没变的（opacity(1)、blur(0)、drop-shadow(…)）不算
T_FILTERDIMS_RATIO = '    if (ratio === undefined || Math.abs(ratio - FILTER_UNCHANGED[name]) > 1e-9) return true;\n'
T_FILTERDIMS_RATIO_OFF = '    if (ratio === undefined) return true;\n'

# 不认识的滤镜函数（custom(…)、url(…)、var(…)）算变淡
T_FILTERDIMS_UNKNOWN = '    if (FILTER_UNCHANGED[name] === undefined) return true;\n'
T_FILTERDIMS_UNKNOWN_OFF = '    if (false) return true;\n'

# 滤镜不写参数时按规范取缺省值（grayscale() 是全效、blur() 是 0）；弄瞎成「不写参数当成没变」
T_FILTERDIMS_DEFAULT = "    const ratio = arg === '' ? FILTER_DEFAULT[name] : ratioOf(arg);\n"
T_FILTERDIMS_DEFAULT_OFF = "    const ratio = arg === '' ? FILTER_UNCHANGED[name] : ratioOf(arg);\n"

# 参数是 0 的，单位认不出也算没变（hue-rotate(0deg)）
T_RATIOOF_ZERO = '  if (n === 0) return 0;\n'
T_RATIOOF_ZERO_OFF = '  if (false) return 0;\n'

# 参数带 % 的按百分比认（contrast(100%)）
T_RATIOOF_PCT = "  return m[2] === '%' ? n / 100 : m[2] === '' || m[2] === 'px' ? n : undefined;\n"
T_RATIOOF_PCT_OFF = "  return m[2] === '' || m[2] === 'px' ? n : undefined;\n"

# 滤镜一律算变淡
T_FILTERDIMS_ALL = 'function filterDims(value: string): boolean {\n'
T_FILTERDIMS_ALL_OFF = 'function filterDims(value: string): boolean {\n  if (value) return true;\n'

# 数组按数字下标取一项（{STEPS[0]}）
T_INDEX_NUM = '        const keys = ts.isNumericLiteral(node.argumentExpression) ? [node.argumentExpression.text] : stringsOf(node.argumentExpression, 0);\n'
T_INDEX_NUM_OFF = '        const keys = stringsOf(node.argumentExpression, 0);\n'

# 数组下标越界、这一项空着的、展开出来的 → 认不出
T_INDEX_RANGE = '              return item && !ts.isOmittedExpression(item) && !ts.isSpreadElement(item) ? item : undefined;\n'
T_INDEX_RANGE_OFF = '              return d.elements[index] ?? d.elements[0];\n'

# 图标位置里经空片（<>…</>）包字也算
T_KEEPER_FRAGMENT = '      (ts.isJsxElement(child) && !/^(?:svg|g)$/.test(tagNameOf(sf, child))) || (ts.isJsxFragment(child) && child.children.some(holds));\n'
T_KEEPER_FRAGMENT_OFF = '      (ts.isJsxElement(child) && !/^(?:svg|g)$/.test(tagNameOf(sf, child)));\n'

# ── 第十五轮（第八版用例）要弄瞎的原文：由 gen-blinds-v19.py 从第八版用例里按锚点抄出来，不手抄 ──
# 分三段：第一段是用例里原文改了的那几行（名字不变——D 组、J 组里引用的不用改；在这里重新赋值，盖过前面那份）；
# 第二段是第七版新规矩要弄瞎的原文（名字带 7）；第三段是第八版新规矩要弄瞎的原文（名字带 8）。「_OFF」是弄瞎以后的写法。

# 样式表里设了透明度、滤镜、动画、蒙版的规则
T_DIMRULE = '  return { file, head: block.head, line: block.line, opacity, filter, fillOpacity, strokeOpacity, animation, mask, important: false, depth: block.depth };\n'
T_DIMRULE_OFF = '  return undefined;\n'

# 样式表里的透明度等于没变的、滤镜等于没有的不算
T_DIM_OPAQUE = '    (opacity === undefined || OPAQUE_ARBITRARY.test(opacity)) &&\n    (filter === undefined || NOTHING.test(filter) || !filterDims(filter)) &&\n'
T_DIM_OPAQUE_OFF = '    (opacity === undefined) &&\n    (filter === undefined || NOTHING.test(filter)) &&\n'

T_DIMRULE_ANYFILTER = '    (opacity === undefined || OPAQUE_ARBITRARY.test(opacity)) &&\n    (filter === undefined || NOTHING.test(filter)) &&\n'  # 上一行弄瞎成另一种写法：滤镜写了就算变淡（drop-shadow(…)、blur(0) 也算）

# 对象里按变量取一项：进它指着的那一项
T_INDEX_ENTER = '        for (const m of members) if (m) enter(m, place, node);\n'
T_INDEX_ENTER_OFF = '        for (const m of members) if (m) void m;\n'

# 方括号里写的滤镜让字变淡、变糊的也算透明度
T_FILTER = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"
T_FILTER_OFF = "      if (name === 'filter' ? false : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"

# 工具类里的下划线换回空格再认（[filter:drop-shadow(0_1px_…)]）
T_FILTER_SPACE = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"
T_FILTER_SPACE_OFF = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"

# 事件处理用的函数认到类的方法、function 声明
T_HANDLER_NAMED = '  if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) return fn.name && ts.isIdentifier(fn.name) ? fn.name.text : undefined;\n'
T_HANDLER_NAMED_OFF = '  if (ts.isFunctionDeclaration(fn)) return fn.name && ts.isIdentifier(fn.name) ? fn.name.text : undefined;\n'

# 事件处理属性里现写的东西算在事件处理里（onClick={this.exportCsv} 这种写着的名字也在它里面）
T_HANDLER_THIS = '        if (handlers.includes(up)) return true;\n'
T_HANDLER_THIS_OFF = '        if (false) return true;\n'

# 透明度等于不变的不算
T_OPAQUE = "    if (m[2] !== undefined ? value !== '100' : !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"
T_OPAQUE_OFF = '    if (true) out.push(raw);\n'

# 样式表里 fill: currentColor 的不算（跟着外面用的）
T_PAINTRULES_CURRENT = '  return value !== undefined && !NOTHING.test(value) && !CURRENT_COLOR.test(value);\n'
T_PAINTRULES_CURRENT_OFF = '  return value !== undefined && !NOTHING.test(value);\n'

# 样式表里 fill: none 的不算
T_PAINTRULES_NOTHING = '  return value !== undefined && !NOTHING.test(value) && !CURRENT_COLOR.test(value);\n'
T_PAINTRULES_NOTHING_OFF = '  return value !== undefined && !CURRENT_COLOR.test(value);\n'

# SVG 画的字带着的手写类，样式表里给它设了 fill、stroke 的也算字的颜色
T_PAINTRULES_PUSH = '  for (const r of paintRulesOn(textClasses)) colored.push(`${r}——SVG 画的字一路带着的类名，这条规则给它设了 fill、stroke`);\n'
T_PAINTRULES_PUSH_OFF = '  for (const r of paintRulesOn(new Set<string>())) colored.push(`${r}——SVG 画的字一路带着的类名，这条规则给它设了 fill、stroke`);\n'

# fill、stroke 是继承的：外面几层带着的类也算
T_PAINT_INHERIT = '      if (el) for (const outcome of classNamesOf(sf, el, new Set())) if (outcome !== null) out.push(outcome);\n'
T_PAINT_INHERIT_OFF = '      if (false) for (const outcome of classNamesOf(sf, el, new Set())) if (outcome !== null) out.push(outcome);\n'

# 这一层自己带的 fill- 工具类、[fill-opacity:…]：画着字的才算（第八版起「包着字的」由 drawsHere 那一行判，原先写作 paints）
T_PAINT = '      const paint = drawsHere ? paintClasses(outcome) : [];\n'

# 规则的选择器里得有字带着的类
T_PAINTRULES_SELECT = "    if (block.head.startsWith('@') || !byComma(block.head).some((part) => (ownClasses(subjectOf(part)) ?? []).some((c) => classes.has(c)))) continue;\n"
T_PAINTRULES_SELECT_OFF = "    if (block.head.startsWith('@')) continue;\n"

# 样式表规则里的 stroke 也算
T_PAINTRULES_PROPS = "    const paints = (['fill', 'stroke'] as const).filter((name) => paintsText(props, name));\n"
T_PAINTRULES_PROPS_OFF = "    const paints = (['fill'] as const).filter((name) => paintsText(props, name));\n"

# 定义里用到了这个参数（解构出来的名字）
T_READS_BOUND = '      if (ts.isIdentifier(node) && bound.has(node.text) && !isDeclarationName(node) && !inHandler(node)) found = true;\n'
T_READS_BOUND_OFF = '      if (ts.isIdentifier(node) && false) found = true;\n'

T_READS_BOUND_ALL = '      if (ts.isIdentifier(node) && bound.has(node.text) && !isDeclarationName(node)) found = true;\n'  # 上一行：事件处理用的函数里才调用的不算用到

T_READS_BOUND_DECL = '      if (ts.isIdentifier(node) && bound.has(node.text) && !inHandler(node)) found = true;\n'  # 上一行：声明里的名字不算用到

# 整个交出去的（{...props}、Object.values(props)）、下标不是写着的字符串的（props[key]）：分不清，当它读了
T_READS_ESCAPE = '      else if (isWhole(node) && !isDeclarationName(node) && !memberOf(node) && !handedToSuper(node) && !inHandler(node)) found = true;\n'
T_READS_ESCAPE_OFF = '      else if (false) found = true;\n'

T_READS_ESCAPE_ALL = '      else if (isWhole(node) && !isDeclarationName(node) && !memberOf(node) && !handedToSuper(node)) found = true;\n'  # 上一行：事件处理里的不算

# 解构出来换了名字的（{ onEmpty: show }）也认
T_READS_RENAME = '        if (prop && (ts.isIdentifier(prop) || ts.isStringLiteralLike(prop)) && prop.text === name) {\n'
T_READS_RENAME_OFF = '        if (prop && (ts.isIdentifier(prop) || ts.isStringLiteralLike(prop)) && prop.text === name && (ts.isIdentifier(el.name) ? el.name.text === name : false)) {\n'

# 解构时留着余下的（{ title, ...rest }）：分不清，当它读了
T_READS_REST = '      else if (ts.isBindingElement(node) && node.dotDotDotToken !== undefined && restOfProps(node)) deeper = true;\n'
T_READS_REST_OFF = '      else if (ts.isBindingElement(node) && node.dotDotDotToken !== undefined && restOfProps(node)) deeper = false;\n'

# SVG 里面画字的元素自己设 fill、stroke 的也算字的颜色
T_SVG = "    const paints = tag === 'text' || tag === 'tspan' || (svgHere && svgTextWithin(node));\n"
T_SVG_OFF = '    const paints = false;\n'

T_SVG_ALL = '    const paints = true;\n'  # 上一行：只有画的字才看 fill、stroke——弄瞎它（什么 SVG 元素都看）

# 事件处理用的函数：这个名字在定义里用到的地方，声明里的名字不算
T7_HANDLER_DECLNAME = '      else if (ts.isIdentifier(node) && !isDeclarationName(node) && !writtenHere(node) && !rebinding(node) && !aliasing(node)) uses.set(node.text, [...(uses.get(node.text) ?? []), node]);\n'
T7_HANDLER_DECLNAME_OFF = '      else if (ts.isIdentifier(node)) uses.set(node.text, [...(uses.get(node.text) ?? []), node]);\n'

# 事件处理用的函数一层层往下算：算进来一个以后再算一轮
T7_HANDLER_ADD = '          handlerFns.add(fn);\n          grew = true;\n'
T7_HANDLER_ADD_OFF = '          handlerFns.add(fn);\n          void 0;\n'

# 这个名字在它自己以外的地方全在事件处理里，才算事件处理用的
T7_HANDLER_ANY = '        if (outside.length && outside.every(inHandler)) {\n'
T7_HANDLER_ANY_OFF = '        if (outside.length) {\n'

# 函数名：隔着调用的括号也认（const onGo = useCallback(() => …, [])）
T7_FNNAME_CALLARG = '      (ts.isCallExpression(p) && p.arguments.includes(node as ts.Expression))\n'
T7_FNNAME_CALLARG_OFF = '      (false)\n'

# 函数名：类的属性里写的箭头函数（exportCsv = () => …）按属性名算
T7_FNNAME_PROP = '    return (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p)) && p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;\n'
T7_FNNAME_PROP_OFF = '    return (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) && p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;\n'

# 函数名：const 定义的箭头函数、function 表达式按变量名算
T7_FNNAME_VAR = '    return (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p)) && p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;\n'
T7_FNNAME_VAR_OFF = '    return (ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p)) && p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;\n'

# 函数名：对象里的一项（{ go: () => … }）按属性名算
T7_FNNAME_OBJPROP = '    return (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p)) && p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;\n'
T7_FNNAME_OBJPROP_OFF = '    return (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;\n'

# 解构余项：是组件那个函数的参数上解构的才算
T7_REST_PARAM = '        if (ts.isParameter(outer)) return outer.parent === fn;\n'
T7_REST_PARAM_OFF = '        if (ts.isParameter(outer)) return true;\n'

# 解构余项：等号右边是 props、this.props 的才算
T7_REST_INIT = '        if (ts.isVariableDeclaration(outer)) return outer.initializer !== undefined && isWhole(peel(outer.initializer));\n'
T7_REST_INIT_OFF = '        if (ts.isVariableDeclaration(outer)) return true;\n'

# 解构余项：从数组、别的对象上解构的不相干（第七版起只认从 props 上解构的）
T7_REST_PROPS = '      else if (ts.isBindingElement(node) && node.dotDotDotToken !== undefined && restOfProps(node)) deeper = true;\n'
T7_REST_PROPS_OFF = '      else if (ts.isBindingElement(node) && node.dotDotDotToken !== undefined) deeper = true;\n'

# 往深一层解构的（{ onEmpty: { render } }）：分不清，当它读了
T7_DEEPER_NESTED = '          else deeper = true;\n'
T7_DEEPER_NESTED_OFF = '          else void 0;\n'

# += 的那句和用到这个名字的地方绑在同一处才接
T7_APPEND_BINDING = '        if (!sameBinding(append.left, expr, expr.text)) continue;\n'
T7_APPEND_BINDING_OFF = '        \n'

T7_APPEND_BINDING_ALL = '        if (true) continue;\n'  # 上一行弄瞎成另一种写法：一律不接（接上去的那一段都不算）

# SVG 的字上的透明度属性：fill-opacity、opacity、stroke-opacity 都认
T7_SVGFAINT_NAMES = "        if (!ts.isJsxAttribute(attr) || !FAINT_SVG_ATTR.has(attr.name.getText(sf).toLowerCase().replace(/-/g, ''))) continue;\n"
T7_SVGFAINT_NAMES_OFF = "        if (!ts.isJsxAttribute(attr) || !['opacity'].includes(attr.name.getText(sf).toLowerCase().replace(/-/g, ''))) continue;\n"

# SVG 的字上的透明度：等于 1 的（1、100%、1.0）不算
T7_SVGFAINT_OPAQUE = '        const ratio = text === undefined ? undefined : OPAQUE_ARBITRARY.test(text) ? 1 : ratioOf(text);\n'
T7_SVGFAINT_OPAQUE_OFF = "        const ratio = text === undefined ? undefined : text === '1' ? 1 : 0.5;\n"

# SVG 的字上的透明度取不到值的（变量、只写了属性名）报认不出
T7_SVGFAINT_UNKNOWN = '        if (ratio === undefined) unknown.push(line);\n'
T7_SVGFAINT_UNKNOWN_OFF = '        if (ratio === undefined) void 0;\n'

# SVG 的字上的透明度小于 1 的报
T7_SVGFAINT_PUSH = '        else if (ratio < 1 - 1e-9) dimmed.push(`第 ${line} 行 ${attr.name.getText(sf)}=${text}（SVG 的字）`);\n'
T7_SVGFAINT_PUSH_OFF = '        else if (false) dimmed.push(`第 ${line} 行 ${attr.name.getText(sf)}=${text}（SVG 的字）`);\n'

# 样式表里按标签选到 SVG 画的字的规则（text { fill }、.b-alert text { fill }）给它设了 fill、stroke 的也算字的颜色
T7_TAGRULE_PUSH = '    for (const r of colorRulesInside(paintTags, paintRuleOf)) colored.push(`${r.file} 第 ${r.line} 行 ${r.head}——按标签选到 SVG 画的字的规则，给它设了 fill、stroke`);\n'
T7_TAGRULE_PUSH_OFF = '    for (const r of []) colored.push(`${r.file} 第 ${r.line} 行 ${r.head}——按标签选到 SVG 画的字的规则，给它设了 fill、stroke`);\n'

# hue-rotate 转了整数圈的（360deg、-720deg、1turn、400grad）颜色不变
T7_HUETURNS = "    if (name === 'hue-rotate' && wholeTurns(arg)) continue;\n"
T7_HUETURNS_OFF = '    \n'

T7_HUETURNS_ALL = "    if (name === 'hue-rotate') continue;\n"  # 上一行弄瞎成另一种写法：hue-rotate 写了就算

# 方括号属性 [fill:…]、[stroke:…] 是字的颜色
T7_PAINTUTIL_PROP = '    if (property) return !NOTHING.test(property[2].trim()) && !CURRENT_COLOR.test(property[2].trim());\n'
T7_PAINTUTIL_PROP_OFF = '    if (property) return false;\n'

T7_PAINTUTIL_PROP_NONE = '    if (property) return !CURRENT_COLOR.test(property[2].trim());\n'  # 上一行：[fill:none] 等于不画的，不算

T7_PAINTUTIL_PROP_CURRENT = '    if (property) return !NOTHING.test(property[2].trim());\n'  # 上一行：[fill:currentColor] 跟着外面用的，不算

# fill-、stroke- 开头的工具类是字的颜色
T7_PAINTUTIL_CLASS = '    return /^(?:fill|stroke)-/.test(utility) && !/^(?:fill|stroke)-(?:current|inherit|transparent|none)$/.test(utility);\n'
T7_PAINTUTIL_CLASS_OFF = '    return false && !/^(?:fill|stroke)-(?:current|inherit|transparent|none)$/.test(utility);\n'

T7_PAINTUTIL_CLASS_KEEP = '    return /^(?:fill|stroke)-/.test(utility);\n'  # 上一行：fill-current、stroke-inherit、fill-transparent、fill-none 等于继承的、透明的，不算

# fill-opacity-、stroke-opacity- 开头的不是颜色（Tailwind 4 里没有这种工具类）
T7_PAINTUTIL_OPACITY = '    if (/^(?:fill|stroke)-opacity-/.test(utility)) return false;\n'
T7_PAINTUTIL_OPACITY_OFF = '    if (/^(?:fill|stroke)-opacity-/.test(utility)) return /^(?:fill|stroke)-/.test(utility);\n'

# 滤镜工具类名字后面不写数字的：blur 是 8px，灰度、反相、乌贼墨是全效
T7_FILTERUTIL_BARE = "  if (tail === undefined) return name === 'blur' ? 'blur(8px)' : percent ? `${name}(100%)` : '';\n"
T7_FILTERUTIL_BARE_OFF = "  if (tail === undefined) return '';\n"

T7_FILTERUTIL_BARE_ALL = '  if (tail === undefined) return `${name}(100%)`;\n'  # 上一行弄瞎成另一种写法：不带数字的 brightness、contrast 也当成全效（Tailwind 4 里没有这种写法）

# blur-none 等于不滤
T7_FILTERUTIL_NONE = "  if (tail === 'none') return '';\n"
T7_FILTERUTIL_NONE_OFF = "  if (tail === 'none') return 'blur(1px)';\n"

# 滤镜工具类让字变淡、变糊的也算透明度
T7_FILTERUTIL_PUSH = '      if (filterDims(filterUtility)) out.push(raw);\n'
T7_FILTERUTIL_PUSH_OFF = '      if (false) out.push(raw);\n'

# 方括号里的 [opacity:0.6] 算透明度
T7_ARBITRARY_OPACITY = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"
T7_ARBITRARY_OPACITY_OFF = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? false : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"

T7_ARBITRARY_OPACITY_ALL = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? true : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"  # 上一行弄瞎成另一种写法：[opacity:1] 也算

# 方括号里的 [fill-opacity:0.5]、[stroke-opacity:0.5]（只对着 SVG 的字）算字的透明度
T7_ARBITRARY_FILLOP = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"
T7_ARBITRARY_FILLOP_OFF = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && false) out.push(raw);\n"

T7_ARBITRARY_FILLOP_ALL = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg) out.push(raw);\n"  # 上一行：[fill-opacity:1] 等于没变的，不算

T7_ARBITRARY_FILLOP_SVG = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"  # 上一行：只对着 SVG 的字算，写在别的元素上不算

# 方括号里的 [animation:…]、[animation-name:…]、[mask-image:…] 认不出里面改没改，设了就算
T7_ARBITRARY_ANIM = '      else if (/^(?:-webkit-)?(?:animation(?:-name)?|mask(?:-image)?)$/.test(name) && !NOTHING.test(value)) out.push(raw);\n'
T7_ARBITRARY_ANIM_OFF = '      else if (false) out.push(raw);\n'

T7_ARBITRARY_ANIM_NONE = '      else if (/^(?:-webkit-)?(?:animation(?:-name)?|mask(?:-image)?)$/.test(name)) out.push(raw);\n'  # 上一行：值是 none 的不算

# 动画工具类：animate-pulse、animate-ping 和认不出的（主题里自定义的）让字变淡
T7_ANIMATE = "    if (/^animate-(?!none$|spin$|bounce$)/.test(utility) && !(bracketed && NOTHING.test(bracketed[1].replace(/_/g, ' ').replace(/!\\s*important/i, '').trim()))) {\n"
T7_ANIMATE_OFF = "    if (false && !(bracketed && NOTHING.test(bracketed[1].replace(/_/g, ' ').replace(/!\\s*important/i, '').trim()))) {\n"

T7_ANIMATE_ALL = "    if (/^animate-/.test(utility) && !(bracketed && NOTHING.test(bracketed[1].replace(/_/g, ' ').replace(/!\\s*important/i, '').trim()))) {\n"  # 上一行弄瞎成另一种写法：animate-none、转圈和弹跳也算

# 样式表规则里的 fill-opacity 只对着 SVG 的字算
T7_DIMRULE_FILLOP_SVG = "  const fillOpacity = svg ? value('fill-opacity') : undefined;\n"
T7_DIMRULE_FILLOP_SVG_OFF = "  const fillOpacity = value('fill-opacity');\n"

T7_DIMRULE_FILLOP_OFF = '  const fillOpacity = undefined;\n'  # 上一行弄瞎成另一种写法：fill-opacity 一律不算

# 样式表规则里的 stroke-opacity 只对着 SVG 的字算
T7_DIMRULE_STROKEOP_SVG = "  const strokeOpacity = svg ? value('stroke-opacity') : undefined;\n"
T7_DIMRULE_STROKEOP_SVG_OFF = "  const strokeOpacity = value('stroke-opacity');\n"

T7_DIMRULE_STROKEOP_OFF = '  const strokeOpacity = undefined;\n'  # 上一行弄瞎成另一种写法：stroke-opacity 一律不算

# 样式表规则里设了动画（animation、animation-name）的算变淡
T7_DIMRULE_ANIM = "  const animation = lastOf(block.body, ['animation', 'animation-name', '-webkit-animation', '-webkit-animation-name']);\n"
T7_DIMRULE_ANIM_OFF = '  const animation = undefined;\n'

# 样式表规则里设了蒙版（mask、mask-image）的算变淡
T7_DIMRULE_MASK = "  const mask = lastOf(block.body, ['mask', 'mask-image', '-webkit-mask', '-webkit-mask-image']);\n"
T7_DIMRULE_MASK_OFF = '  const mask = undefined;\n'

# 动画的值是 none 的不算
T7_DIMRULE_ANIM_NONE = '    (animation === undefined || NOTHING.test(animation)) &&\n'
T7_DIMRULE_ANIM_NONE_OFF = '    (animation === undefined) &&\n'

# 蒙版的值是 none 的不算
T7_DIMRULE_MASK_NONE = '    (mask === undefined || NOTHING.test(mask))\n'
T7_DIMRULE_MASK_NONE_OFF = '    (mask === undefined)\n'

# fill-opacity 等于 1 的不算
T7_DIMRULE_FILLOP_OPAQUE = '    (fillOpacity === undefined || OPAQUE_ARBITRARY.test(fillOpacity)) &&\n'
T7_DIMRULE_FILLOP_OPAQUE_OFF = '    (fillOpacity === undefined) &&\n'

# stroke-opacity 等于 1 的不算
T7_DIMRULE_STROKEOP_OPAQUE = '    (strokeOpacity === undefined || OPAQUE_ARBITRARY.test(strokeOpacity)) &&\n'
T7_DIMRULE_STROKEOP_OPAQUE_OFF = '    (strokeOpacity === undefined) &&\n'

# 样式表里给 SVG 的字一路带着的类设了透明度、fill-opacity 的也算
T7_TEXTCLASSES_DIM = '    ...(paintTags.size ? dimRulesOn((name) => textClasses.has(name), true) : []),\n'
T7_TEXTCLASSES_DIM_OFF = '    \n'

# SVG 的字一路带着的类（它自己的、所在那一段里往外每一层的、进定义时从外面带下来的）记下来
T7_TEXTCLASSES_PUSH = '      classesOf(textAncestors(node)).forEach((c) => textClasses.add(c));\n'
T7_TEXTCLASSES_PUSH_OFF = '      \n'

# 往外找包着它的元素只找到所在的那一段、引用处那个元素为止
T7_ANCESTOR_STOP = '    for (let holder = from.parent; holder && holder !== enteredDef() && holder !== usage; holder = holder.parent) {\n      const el = ts.isJsxElement(holder) ? holder.openingElement : ts.isJsxSelfClosingElement(holder) ? holder : undefined;\n'
T7_ANCESTOR_STOP_OFF = '    for (let holder = from.parent; holder; holder = holder.parent) {\n      const el = ts.isJsxElement(holder) ? holder.openingElement : ts.isJsxSelfClosingElement(holder) ? holder : undefined;\n'

# 进定义时把引用处外面带着的类带下去
T7_CARRY_PUSH = '    pathSets.push(textAncestors(from));\n'
T7_CARRY_PUSH_OFF = '    pathSets.push([]);\n'

# 渲染出来带 SVG 画的字的定义记下来
T7_CARRY_MARK = '      defStack.forEach((d) => defsRenderingText.add(d));\n'
T7_CARRY_MARK_OFF = '      void defStack;\n'

# 画着字的定义在别处又被用到：那里外面带着的工具类也记下来
T7_CARRY_AGAIN_UTIL = '        carried.forEach((o) => textOutcomes.push(o));\n'
T7_CARRY_AGAIN_UTIL_OFF = '        \n'

# 画着字的定义在别处又被用到：那里外面带着的类名也记下来
T7_CARRY_AGAIN_CLS = '        classesOf(carried).forEach((c) => textClasses.add(c));\n'
T7_CARRY_AGAIN_CLS_OFF = '        \n'

# 进定义时带下来的那几层的工具类记下来
T7_TEXTOUT_PUSH = '      pathSets.forEach((level) => textOutcomes.push(...level));\n'
T7_TEXTOUT_PUSH_OFF = '      \n'

# 包着别的本文件组件的那一层带的 fill、stroke 工具类：报
T7_TEXTOUT_PAINT = "      if (paint.length) colored.push(`${outcome}——包着别的本文件组件的一层带的 ${paint.join(' ')}（里面用 SVG 画的字跟着用）`);\n"
T7_TEXTOUT_PAINT_OFF = "      if (false) colored.push(`${outcome}——包着别的本文件组件的一层带的 ${paint.join(' ')}（里面用 SVG 画的字跟着用）`);\n"

# 包着别的本文件组件的那一层带的 [fill-opacity:0.5]：报
T7_TEXTOUT_FAINT = "      if (svgOnly.length) dimmed.push(`${outcome}——包着别的本文件组件的一层带的 ${svgOnly.join(' ')}（里面用 SVG 画的字跟着变淡）`);\n"
T7_TEXTOUT_FAINT_OFF = "      if (false) dimmed.push(`${outcome}——包着别的本文件组件的一层带的 ${svgOnly.join(' ')}（里面用 SVG 画的字跟着变淡）`);\n"

# 包着提示条的组件带的 fill、stroke、字的透明度——只在提示条里有 SVG 画的字时才算
T7_OUTER_GATE = '  if (paintTags.size) {\n'
T7_OUTER_GATE_OFF = '  if (true) {\n'

# 包着提示条的组件带着的 fill、stroke 工具类：先记下
T7_OUTERPAINT_COLLECT = "      if (paint.length) outerPaint.push(`第 ${line} 行 ${paint.join(' ')}${mark}`);\n"
T7_OUTERPAINT_COLLECT_OFF = "      if (false) outerPaint.push(`第 ${line} 行 ${paint.join(' ')}${mark}`);\n"

# 包着提示条的组件带着的 [fill-opacity:0.5]：先记下
T7_OUTERFAINT_COLLECT = "      if (faintText.length) outerFaint.push(`第 ${line} 行 ${faintText.join(' ')}${mark}`);\n"
T7_OUTERFAINT_COLLECT_OFF = "      if (false) outerFaint.push(`第 ${line} 行 ${faintText.join(' ')}${mark}`);\n"

# 包着提示条的组件带着的 fill、stroke 工具类：报
T7_OUTER_PAINT = '    colored.push(...outerPaint);\n'
T7_OUTER_PAINT_OFF = '    \n'

# 包着提示条的组件带着的字的透明度：报
T7_OUTER_FAINT = '    dimmed.push(...outerFaint);\n'
T7_OUTER_FAINT_OFF = '    \n'

# 包着提示条的组件带着的类，样式表里设了 fill、stroke 的也算字的颜色
T7_OUTER_RULE = '    for (const r of paintRulesOn(outerClasses)) colored.push(`${r}——外面包着的几层的类名，这条规则给它设了 fill、stroke（SVG 画的字跟着用）`);\n'
T7_OUTER_RULE_OFF = '    for (const r of paintRulesOn(new Set<string>())) colored.push(`${r}——外面包着的几层的类名，这条规则给它设了 fill、stroke（SVG 画的字跟着用）`);\n'

# 提示条根节点带着的类也算 SVG 的字一路带着的
T7_ROOTCLASSES_PUSH = '      rootClasses.forEach((c) => textClasses.add(c));\n'
T7_ROOTCLASSES_PUSH_OFF = '      \n'

# 解构里那一项的名字、换名解构里取的是哪一项（{ onEmpty: show } 的 onEmpty）是声明里的名字
T7_DECLNAME_BINDING = '  if (ts.isBindingElement(p)) return p.name === id || p.propertyName === id;\n'
T7_DECLNAME_BINDING_OFF = '  if (ts.isBindingElement(p)) return false;\n'

# 参数的名字是声明里的名字
T7_DECLNAME_PARAM = '    (ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) ||\n      ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isNamedTupleMember(p) || ts.isTypeParameterDeclaration(p) || ts.isClassDeclaration(p) ||\n'
T7_DECLNAME_PARAM_OFF = '    (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) ||\n      ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isNamedTupleMember(p) || ts.isTypeParameterDeclaration(p) || ts.isClassDeclaration(p) ||\n'

T7_DECLNAME_VAR = '    (ts.isParameter(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) ||\n      ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isNamedTupleMember(p) || ts.isTypeParameterDeclaration(p) || ts.isClassDeclaration(p) ||\n'  # 上一行：变量声明的名字是声明里的名字

# 声明里的名字：得是那一个声明的 name（对象里简写的 { show } 是在取它的值，不算）
T7_DECLNAME_NAME = '    (p as ts.NamedDeclaration).name === id\n'
T7_DECLNAME_NAME_OFF = '    (p as ts.NamedDeclaration).name === undefined\n'

# 包着 children 的那几层：解构出来的 children 这个名字不算渲染它的地方
T7_ENVELOPING_DECLNAME = "      if (ts.isIdentifier(node) && node.text === 'children' && !isDeclarationName(node)) {\n"
T7_ENVELOPING_DECLNAME_OFF = "      if (ts.isIdentifier(node) && node.text === 'children') {\n"

# 这个元素在不在 svg 里面：自己的 JSX 这么包着的，或者引用处在 svg 里面带进来的
T8_SVGHERE = '    const svgHere = inSvg(node) || (svgPaths[svgPaths.length - 1] ?? false);\n'
T8_SVGHERE_OFF = '    const svgHere = false;\n'

# 包着字的：它里面用到的本文件组件、常量、函数渲染出来的字也算（不只是它自己的 JSX 里的）
T8_SVGTEXTWITHIN = "    const paints = tag === 'text' || tag === 'tspan' || (svgHere && svgTextWithin(node));\n"
T8_SVGTEXTWITHIN_OFF = "    const paints = tag === 'text' || tag === 'tspan' || (svgHere && textWithin(node));\n"

# 字写在自己 JSX 里面的元素，它带的 fill-、stroke- 工具类和 [fill-opacity:…] 在这儿报
T8_DRAWSHERE = "    const drawsHere = tag === 'text' || tag === 'tspan' || (svgHere && textWithin(node));\n"
T8_DRAWSHERE_OFF = '    const drawsHere = false;\n'

# 定义的 JSX 里直接有 text、tspan 的，是画着字的定义
T8_DRAW_SEED = '          if (isElement(n) && /^(?:text|tspan)$/.test(n.tagName.getText(sf))) defsDrawingText.add(def);\n'
T8_DRAW_SEED_OFF = '          if (isElement(n) && /^(?:text|tspan)$/.test(n.tagName.getText(sf))) void def;\n'

# 找画着字的定义时，事件处理属性里用到的不算（点了以后才渲染）
T8_DRAW_HANDLER = '          else if (handlerOnly(n)) return;\n'
T8_DRAW_HANDLER_OFF = '          else if (handlerOnly(n)) void n;\n'

# 谁用到谁：记下「这个定义用到了那个定义」
T8_DRAW_USERS = '                users.set(d, [...(users.get(d) ?? []), def]);\n'
T8_DRAW_USERS_OFF = '                void d;\n'

# 画着字这件事顺着「谁用到谁」往外传（一层套一层的）
T8_DRAW_PROP = '    for (const draws of defsDrawingText) for (const user of users.get(draws) ?? []) if (!defsDrawingText.has(user)) defsDrawingText.add(user);\n'
T8_DRAW_PROP_OFF = '    void users;\n'

# 事件处理的属性（名字是 on… 开头的）
T8_HANDLERONLY_ATTR = '  const handlerOnly = (n: ts.Node): boolean => ts.isJsxAttribute(n) && HANDLER_ATTR.test(n.name.getText(sf)) && !renderPropOf(n);\n'
T8_HANDLERONLY_ATTR_OFF = '  const handlerOnly = (n: ts.Node): boolean => false;\n'

# 挂在本文件组件上、定义里当值用了的（onDone={() => <text />}）不算事件处理
T8_HANDLERONLY_RENDERPROP = '  const handlerOnly = (n: ts.Node): boolean => ts.isJsxAttribute(n) && HANDLER_ATTR.test(n.name.getText(sf)) && !renderPropOf(n);\n'
T8_HANDLERONLY_RENDERPROP_OFF = '  const handlerOnly = (n: ts.Node): boolean => ts.isJsxAttribute(n) && HANDLER_ATTR.test(n.name.getText(sf));\n'

# 这个节点用到的是哪个本文件定义：本文件的组件（<DraftHint />）、写着本文件名字的标识符（{el}、renderHint()）
T8_REFNAME = '  const referencedName = (n: ts.Node): string | undefined => (isElement(n) ? n.tagName.getText(sf) : ts.isIdentifier(n) && !isDeclarationName(n) ? n.text : undefined);\n'
T8_REFNAME_OFF = '  const referencedName = (n: ts.Node): string | undefined => (undefined);\n'

# 看这一层里面画没画字时，事件处理属性里写的不算
T8_SVGTEXT_HANDLER = '      if (handlerOnly(n)) return;\n'
T8_SVGTEXT_HANDLER_OFF = '      if (false) return;\n'

# 引用处在 svg 里面：带进定义
T8_FROMINSVG_USE = '  const fromInSvg = (from: ts.Node): boolean => (svgPaths[svgPaths.length - 1] ?? false) || insideSvg(from);\n'
T8_FROMINSVG_USE_OFF = '  const fromInSvg = (from: ts.Node): boolean => (svgPaths[svgPaths.length - 1] ?? false);\n'

T8_FROMINSVG_CARRY = '  const fromInSvg = (from: ts.Node): boolean => insideSvg(from);\n'  # 上一行弄瞎成另一种写法：外面带进来的 svg 不接着带

# 进定义时把「在不在 svg 里面」带下去
T8_SVGPATH_PUSH = '    svgPaths.push(inSvg);\n'
T8_SVGPATH_PUSH_OFF = '    svgPaths.push(false);\n'

# 头一遍没带 svg 进过的定义，后来在 svg 里面用到时再进一遍
T8_ENTER_RECHECK = '    if (entered.has(key) && (!inSvg || enteredInSvg.has(key))) {\n'
T8_ENTER_RECHECK_OFF = '    if (entered.has(key)) {\n'

# 标签上的 filter、mask 属性包着字的也算
T8_ATTR_LOOP = "      for (const name of ['filter', 'mask']) {\n"
T8_ATTR_LOOP_OFF = '      for (const name of []) {\n'

# 标签上的 filter、mask 取不到值的（写成变量）报认不出
T8_ATTR_UNKNOWN = '        if (!ts.isStringLiteral(value)) unknown.push(line);\n'
T8_ATTR_UNKNOWN_OFF = '        if (!ts.isStringLiteral(value)) void 0;\n'

# 标签上的 filter 等于没设的不算（filter="none"）
T8_ATTR_FILTER_NONE = "        else if (name === 'filter' ? filterDims(value.text) : !NOTHING.test(value.text.trim())) dimmed.push(`第 ${line} 行 ${name}=${value.text}（SVG 的字）`);\n"
T8_ATTR_FILTER_NONE_OFF = "        else if (name === 'filter' ? true : !NOTHING.test(value.text.trim())) dimmed.push(`第 ${line} 行 ${name}=${value.text}（SVG 的字）`);\n"

# 标签上的 mask 等于没设的不算（mask="none"）
T8_ATTR_MASK_NONE = "        else if (name === 'filter' ? filterDims(value.text) : !NOTHING.test(value.text.trim())) dimmed.push(`第 ${line} 行 ${name}=${value.text}（SVG 的字）`);\n"
T8_ATTR_MASK_NONE_OFF = "        else if (name === 'filter' ? filterDims(value.text) : true) dimmed.push(`第 ${line} 行 ${name}=${value.text}（SVG 的字）`);\n"

# 方括号里的滤镜等于没设的不算（[filter:none]、[filter:initial]）
T8_FILTERDIMS_NOTHING = '  if (NOTHING.test(rest)) return false;\n'
T8_FILTERDIMS_NOTHING_OFF = '  if (false) return false;\n'

# 类组件的构造器就是「组件的那个函数」
T8_CTOR = '    const ctor = ts.isClassDeclaration(def) ? def.members.find((m) => ts.isConstructorDeclaration(m)) : undefined;\n'
T8_CTOR_OFF = '    const ctor = undefined;\n'

# 构造器的参数就是组件的那个参数
T8_CTOR_USE = '    const fn: { parameters: ts.NodeArray<ts.ParameterDeclaration> } | undefined = fnOf(def) ?? ctor;\n'
T8_CTOR_USE_OFF = '    const fn: { parameters: ts.NodeArray<ts.ParameterDeclaration> } | undefined = fnOf(def);\n'

# 原样交给父类的（super(props)）不算取值
T8_SUPER = '      return ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.SuperKeyword && p.arguments.some((a) => a === id);\n'
T8_SUPER_OFF = '      return false;\n'

# 函数名：赋值号右边直接写的函数按赋值号左边的名字叫（this.handleClick = () => …）
T8_FNNAME_ASSIGN = '    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left !== node) {\n'
T8_FNNAME_ASSIGN_OFF = '    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && false) {\n'

# 赋值号左边是取属性的（this.handleClick、obj.go）也认得那个名字
T8_ASSIGNEDNAME_PROP = '    const assignedName = (left: ts.Node): string | undefined => (ts.isIdentifier(left) ? left.text : ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.name) ? left.name.text : undefined);\n'
T8_ASSIGNEDNAME_PROP_OFF = '    const assignedName = (left: ts.Node): string | undefined => (ts.isIdentifier(left) ? left.text : undefined);\n'

# 赋值号左边那一处不算用到（this.handleClick = …）
T8_WRITTENHERE = '      if (ts.isBinaryExpression(p) && p.left === id && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;\n'
T8_WRITTENHERE_OFF = '      if (ts.isBinaryExpression(p) && p.left === id && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return false;\n'

T8_WRITTENHERE_ANYOP = '      if (ts.isBinaryExpression(p) && p.left === id && true) return true;\n'  # 上一行弄瞎成另一种写法：比较运算的左边也算赋值号左边（{go === undefined} 里的 go）

# 取绑定副本的那一处不算用到（绑回它自己身上、交给一个新变量）
T8_REBINDING = '      return ts.isVariableDeclaration(p) || (ts.isBinaryExpression(p) && p.right === copy && assignedName(p.left) === id.text);\n'
T8_REBINDING_OFF = '      return false;\n'

T8_REBINDING_VAR = '      return false || (ts.isBinaryExpression(p) && p.right === copy && assignedName(p.left) === id.text);\n'  # 上一行弄瞎成另一种写法：交给新变量的不算（只认绑回它自己身上的）

T8_REBINDING_SELF = '      return ts.isVariableDeclaration(p) || false;\n'  # 上一行弄瞎成另一种写法：绑回它自己身上的不算（只认交给新变量的）

T8_REBINDING_ANY = '      return true;\n'  # 上一行弄瞎成另一种写法：取绑定副本的那一处一概不算用到

# 换名字：等号右边是标识符的（const g = go，包着括号、as 的也算）
T8_ALIAS_SRC_IDENT = '      return core && ts.isIdentifier(core) ? core.text : core && ts.isCallExpression(core) ? boundName(core) : undefined;\n'
T8_ALIAS_SRC_IDENT_OFF = '      return core && false ? core.text : core && ts.isCallExpression(core) ? boundName(core) : undefined;\n'

# 换名字：等号右边是取绑定副本的调用的（const bound = go.bind(this)）
T8_ALIAS_SRC_BIND = '      return core && ts.isIdentifier(core) ? core.text : core && ts.isCallExpression(core) ? boundName(core) : undefined;\n'
T8_ALIAS_SRC_BIND_OFF = '      return core && ts.isIdentifier(core) ? core.text : undefined;\n'

# 只是换个名字的等号右边那一处不算用到（const g = go）
T8_ALIASING = '      return ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && peel(decl.initializer ?? id) === id;\n'
T8_ALIASING_OFF = '      return false;\n'

T8_ALIASING_ANY = '      return true;\n'  # 上一行弄瞎成另一种写法：哪个标识符都当成换名字的等号右边（用到的地方一概不算）

# 换名字的几处：新名字算这个函数的名字
T8_ALIAS_USE = '      for (const [alias, source] of aliases) {\n'
T8_ALIAS_USE_OFF = '      for (const [alias, source] of [] as Array<[string, string]>) {\n'

# 换名字也算到不再增加为止：加进来一个以后再算一轮
T8_ALIAS_GREW = '            grew = true;\n'
T8_ALIAS_GREW_OFF = '            void 0;\n'

# 这个函数的一组名字都用上（原名、换的名字、绑定副本的新名字）
T8_NAMES_ALL = '        const outside = [...names].flatMap((name) => uses.get(name) ?? []).filter((use) => !inside(use, fn));\n'
T8_NAMES_ALL_OFF = '        const outside = (uses.get([...names][0]) ?? []).filter((use) => !inside(use, fn));\n'

# 带 !important 的压过不带的（后写的不带 !important 的压不过前面带 !important 的）
T8_LASTOF_IMPORTANT = '    if (winner === undefined || important || !winnerImportant) {\n'
T8_LASTOF_IMPORTANT_OFF = '    if (winner === undefined || important) {\n'

T8_LASTOF_IMPORTANT2 = '    if (winner === undefined || !winnerImportant) {\n'  # 上一行弄瞎成另一种写法：后写的带 !important 的压不过前面不带 !important 的

# 样式表里带 -webkit- 前缀的动画（-webkit-animation、-webkit-animation-name）也认
T8_ANIM_WEBKIT = "  const animation = lastOf(block.body, ['animation', 'animation-name', '-webkit-animation', '-webkit-animation-name']);\n"
T8_ANIM_WEBKIT_OFF = "  const animation = lastOf(block.body, ['animation', 'animation-name']);\n"

T8_ANIM_FIRST = "  const animation = orderedDeclarations(block.body).find(([n]) => ['animation', 'animation-name', '-webkit-animation', '-webkit-animation-name'].includes(n))?.[1];\n"  # 上一行弄瞎成另一种写法：动画取先写的那个（长写在前、简写在后时以长写为准）

# 样式表里带 -webkit- 前缀的蒙版（-webkit-mask、-webkit-mask-image）也认
T8_MASK_WEBKIT = "  const mask = lastOf(block.body, ['mask', 'mask-image', '-webkit-mask', '-webkit-mask-image']);\n"
T8_MASK_WEBKIT_OFF = "  const mask = lastOf(block.body, ['mask', 'mask-image']);\n"

T8_MASK_FIRST = "  const mask = orderedDeclarations(block.body).find(([n]) => ['mask', 'mask-image', '-webkit-mask', '-webkit-mask-image'].includes(n))?.[1];\n"  # 上一行弄瞎成另一种写法：蒙版取先写的那个

# 样式表里带 -webkit- 前缀的滤镜也认
T8_FILTER_WEBKIT = "  const filter = lastOf(block.body, ['filter', '-webkit-filter']);\n"
T8_FILTER_WEBKIT_OFF = "  const filter = lastOf(block.body, ['filter']);\n"

# 方括号属性的属性名先转小写再认（带前缀的 [-WEBKIT-mask-image:…] Tailwind 也生成样式）
T8_UTIL_LOWERCASE = '      const name = spelled.toLowerCase();\n'
T8_UTIL_LOWERCASE_OFF = '      const name = spelled;\n'

# 方括号属性里带 -webkit- 前缀的滤镜（[-webkit-filter:blur(2px)]）也算
T8_UTIL_WEBKITFILTER = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"
T8_UTIL_WEBKITFILTER_OFF = "      if (name === 'filter' ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"

# 方括号里的滤镜先去掉 !important 再判（[filter:none!important]）
T8_UTIL_FILTER_IMPORTANT = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(value.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"
T8_UTIL_FILTER_IMPORTANT_OFF = "      if (/^(?:-webkit-)?filter$/.test(name) ? filterDims(written.replace(/_/g, ' ')) : name === 'opacity' ? !OPAQUE_ARBITRARY.test(value) : (name === 'fill-opacity' || name === 'stroke-opacity') && svg && !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"

# 方括号属性里带 -webkit- 前缀的动画、蒙版（[-webkit-mask-image:…]、[-webkit-animation:…]）也算
T8_UTIL_WEBKITANIM = '      else if (/^(?:-webkit-)?(?:animation(?:-name)?|mask(?:-image)?)$/.test(name) && !NOTHING.test(value)) out.push(raw);\n'
T8_UTIL_WEBKITANIM_OFF = '      else if (/^(?:animation(?:-name)?|mask(?:-image)?)$/.test(name) && !NOTHING.test(value)) out.push(raw);\n'

# animate-[…] 方括号里的值等于没设的不算（animate-[none]）
T8_ANIMATE_BRACKET_NONE = "    if (/^animate-(?!none$|spin$|bounce$)/.test(utility) && !(bracketed && NOTHING.test(bracketed[1].replace(/_/g, ' ').replace(/!\\s*important/i, '').trim()))) {\n"
T8_ANIMATE_BRACKET_NONE_OFF = '    if (/^animate-(?!none$|spin$|bounce$)/.test(utility)) {\n'

T8_ANIMATE_BRACKET_ALL = "    if (/^animate-(?!none$|spin$|bounce$)/.test(utility) && !(bracketed && /.*/.test(bracketed[1].replace(/_/g, ' ').replace(/!\\s*important/i, '').trim()))) {\n"  # 上一行弄瞎成另一种写法：方括号里写的一概不算（animate-[fade_1s] 也漏）


MUTANTS = [
    # ── C：样式表 ──
    ("C01", BIDS, C_INFO, ".b-tag--info    { background: #f4f4f5; border-color: #e9e9eb; color: #909399; }\n", [(TS1, A, "#909399")]),
    ("C02", BIDS, C_BASE_COLOR, "}\n", [(TS1, A, "var(--foreground)")]),
    ("C03", BIDS, C_DANGER, ".b-tag--danger  { background: #fef0f0; border-color: #fde2e2; -webkit-text-fill-color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),
    ("C04", BIDS, C_SUCC, ".b-tag--success { background: #f0f9eb; border-color: #e1f3d8; COLOR : #67c23a }\n", [(TS1, A, "#67c23a")]),
    ("C05", BIDS, APPEND, "\n.b-tag--warning, .b-tag--info { color: #e6a23c; }\n", [(TS1, A, "#e6a23c")]),
    ("C06", BIDS, APPEND, "\n.b-tag { color: #909399; }\n", [(TS1, A, "#909399")]),
    ("C07", BIDS, APPEND, "\n@media (min-width: 1px) { .b-tag--danger { color: #f56c6c; } }\n", [(TS1, A, "#f56c6c")]),
    ("C08", BIDS, APPEND, "\n@supports (display: block) { @media screen { .b-tag { color: #909399; } } }\n", [(TS1, A, "#909399")]),
    ("C09", BIDS, APPEND, "\n.b-tag.b-tag--danger { color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),
    ("C10", BIDS, APPEND, "\n.b-tag--danger:hover { color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),
    ("C11", GLOBAL, APPEND, "\n.b-tag--success { color: #67c23a; }\n", [(TS1, A, "#67c23a")]),
    ("C12", SHARED, APPEND, "\n@media print { .b-tag--info { color: #909399; } }\n", [(TS1, A, "#909399")]),
    ("C13", BIDS, APPEND, "\n.b-tag { color: #909399 !important; }\n", [(TS1, A, "#909399")]),
    ("C14", BIDS, "  border: 1px solid transparent; white-space: nowrap;\n  color: var(--foreground);\n", "  border: 1px solid transparent; white-space: nowrap;\n  color: inherit;\n", [(TS1, A, "inherit")]),
    ("C15", BIDS, C_DANGER, ".b-tag--danger  { background: #fef0f0; border-color: #fde2e2; &:hover { color: #f56c6c; } }\n", [(TS1, A, "#f56c6c")]),
    ("C16", BIDS, APPEND, "\n.cq-reply { .b-tag--success { color: #67c23a; } }\n", [(TS1, A, "#67c23a")]),
    ("C19", BIDS, APPEND, "\n.b-tag--dan/**/ger { color: #f56c6c; }\n", [(TS1, A, "紧贴着字母")]),  # 按设计拦下
    ("C22", BIDS, C_BASE_COLOR, "  color: var(--foreground); color: #909399;\n}\n", [(TS1, A, "#909399")]),
    ("C28", BIDS, APPEND, "\n}\n", [(TS1, A, "多一个右花括号")]),
    ("C29", BIDS, APPEND, "\n.b-tag { color: ", [(TS1, A, "花括号配不上对")]),
    ("C31", BIDS, APPEND, "\n@med/**/ia (min-width: 1px) { .b-tag { color: #909399; } }\n", [(TS1, A, "紧贴着字母")]),
    ("C34", BIDS, APPEND, "\n.b-tag--danger { background: url(//cdn.example.com/x.png); color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),
    ("C35", BIDS, APPEND, '\n.x { content: "/*"; }\n.b-tag--danger { color: #f56c6c; }\n/* 尾注 */\n', [(TS1, A, '.x { content: "/*"')]),  # 按设计拦下
    ("C37", BIDS, APPEND, '\n.x { font-family: "Foo /* Bar"; }\n.b-tag--danger { color: #f56c6c; }\n', [(TS1, A, "#f56c6c")]),  # 后面再没有注释结尾，去注释动不了它：照常按值抓住
    ("C38", BIDS, APPEND, "\n:where(.b-tag--danger) { color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),
    ("C38b", BIDS, APPEND, "\nem:where(.b-tag--danger) { color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),  # 套在 :where() 里、前面带着标签名（D 组配对用）
    ("C39", BIDS, APPEND, "\n:is(.b-tag, .x) { color: #909399; }\n", [(TS1, A, "#909399")]),
    ("C40", BIDS, APPEND, "\n.b-tag--danger::before { color: #f56c6c; }\n", 等价),  # 伪元素上的颜色管的是生成的内容
    ("C49", BIDS, APPEND, '\n@import url("x.css"); .b-tag--danger { color: #f56c6c; }\n', [(TS1, A, "#f56c6c")]),
    ("C57", GLOBAL, APPEND, "\n.b-tag { color: var(--foreground); }\n", [(TS1, A, "app/globals.css")]),
    ("C61", BIDS, APPEND, '\n.x { content: "/*"; }\n.b-tag--danger { color: #f56c6c; }\n.y { content: "*/"; }\n', [(TS1, A, '.x { content: "/*"; }')]),  # 按设计拦下；吃掉一条规则以后花括号仍配得上对，只剩原文检查抓得住
    ("C58", BIDS, APPEND, "\n@media (min-width: 1px) {/* 小屏 */\n  .b-tag--danger { color: #f56c6c; }\n/* 收尾 */}\n", [(TS1, A, "{/* 小屏 */")]),  # 按设计拦下
    ("C59", BIDS, APPEND, "\n.b-tag, .x { color: #909399; }\n", [(TS1, A, "#909399")]),
    ("C24", BIDS, C_SUCC, ".b-tag--success { border-color: #e1f3d8; }\n", [(TS2, A, "底色还在")]),
    ("C25", BIDS, C_SUCC, ".b-tag--success { background: #f0f9eb; }\n", [(TS2, A, "边框色还在")]),
    ("C26", BIDS, C_SUCC, "", [(TS2, A, "变体规则还在")]),
    ("C27", BIDS, C_SUCC, "@media screen { .b-tag--success { background: #f0f9eb; border-color: #e1f3d8; } }\n", [(TS2, A, "变体规则还在")]),
    ("C17", BIDS, APPEND, '\n.b-tag--info { --probe: url("a;b { c: d }"); }\n', 等价),
    ("C18", BIDS, APPEND, "\n/* .b-tag--danger { color: #f56c6c; } */\n", 等价),
    ("C20", BIDS, APPEND, "\n.b-tag--info { background-color: #f4f4f5; --tag-color: #909399; text-decoration-color: #909399; border-top-color: #e9e9eb; fill: #909399; }\n", 等价),
    ("C21", BIDS, C_BASE_COLOR, "  color: #909399; color: var(--foreground);\n}\n", 等价),
    ("C23", BIDS, C_BASE_COLOR, "  -webkit-text-fill-color: #909399; -webkit-text-fill-color: var(--foreground); color: var(--foreground);\n}\n", 等价),
    ("C30", BIDS, C_BASE_COLOR, "  color:\n    var(--foreground) ;\n}\n", 等价),
    ("C33", BIDS, APPEND, "\n.b-tag--danger { background: url(data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=); }\n", 等价),
    ("C36", BIDS, APPEND, '\n.x { content: "a/*b"; }\n', 等价),
    ("C41", BIDS, APPEND, "\n.b-tag .ico { color: #f56c6c; }\n", 等价),
    ("C43a", BIDS, APPEND, "\n.b-tags { color: #909399; }\n", 等价),
    ("C43b", BIDS, APPEND, "\n.xb-tag { color: #909399; }\n", 等价),
    ("C44", BIDS, APPEND, "\n.b-tag--success { font-weight: 700; }\n", 等价),
    ("C47", [(BIDS, C_INFO, ".b-tag--info, .b-tag--warning { background: #f4f4f5; border-color: #e9e9eb; }\n"), (BIDS, C_WARN, "")], None, None, [(TS2, A, "两两不同")]),  # 第五轮起按设计拦下（第二轮评审 N03b）：两个色调并成一条规则、底色边框相同，就分不出色调
    ("C48", BIDS, APPEND, "\n.b-tag--dan/**/ger { background: red; }\n", [(TS1, A, "紧贴着字母")]),  # 按设计拦下
    ("C53", BIDS, APPEND, "\n@keyframes blink { from { color: red } to { color: blue } }\n", 等价),
    ("C56", BIDS, APPEND, "\n.b-tag { --probe: 1; }\n", 等价),
    ("C60", BIDS, APPEND, "\n@media (min-width: 1px) {/* 小屏 */\n  .x { color: red; }\n}\n", 等价),
    ("C62", [(BIDS, ".b-tag {\n  display: inline-flex;", "@media (min-width: 1px) {\n.b-tag {\n  display: inline-flex;"), (BIDS, C_BASE_COLOR, "  color: var(--foreground);\n} }\n")], None, None, [(TS1, A, "顶层")]),
    ("C64", BIDS, C_BASE_COLOR, "  color: var(--foreground) !important;\n}\n", 等价),
    ("C65", BIDS, C_BASE_COLOR, "  -webkit-text-fill-color: var(--foreground);\n}\n", 等价),
    # ── P：页面里标签的类名 ──
    ("P01", DETAIL, '<Link href={`/bids/${projectId}/clarifications`} className="b-tag b-tag--warning">', '<Link href={`/bids/${projectId}/clarifications`} className="b-tag">', [(TP3, A, "没带色调的变体类")]),
    ("P01b", DETAIL, '<span className="b-tag b-tag--warning">未签署</span>', '<span className="b-tag">未签署</span>', [(TP3, A, "没带色调的变体类")]),
    ("P02", DETAIL, P_DETAIL_TERNARY, '`b-tag ${c.type === "question" ? "b-tag--info" : ""}`', [(TP3, A, "没带色调的变体类")]),
    ("P03", DETAIL, P_DETAIL_TERNARY, "`b-tag ${tone}`", [(TP3, A, "认不出")]),
    ("P04", MYBIDS, P_MYBIDS_TERNARY, '`b-tag ${row.receiptSignature ? "b-tag--success" : ""}`', [(TP3, A, "没带色调的变体类")]),
    ("P05", SUBMIT, P_SUBMIT_TERNARY, '`b-tag ${existingSubmission.status === "submitted" ? "b-tag--success" : "b-tag"} `', [(TP3, A, "没带色调的变体类")]),
    ("P06", CLAR, '<span className="b-tag b-tag--warning">{pendingCount} 条待答复</span>', '<span className="b-tag">{pendingCount} 条待答复</span>', [(TP3, A, "没带色调的变体类")]),
    ("P06b", CLAR, P_CLAR_TERNARY, '`b-tag ${c.status === "待回复" ? "b-tag--warning" : "b-tag--"}`', [(TP3, A, "没带色调的变体类")]),
    ("P07", CARD, P_CARD_INFO, '<span className="b-tag">{q.supplierName}</span>', [(TP3, A, "没带色调的变体类")]),
    ("P08", [(CARD, P_CARD_INFO, '<span className={`b-tag ${TONE}`}>{q.supplierName}</span>'), (CARD, APPEND, '\nconst TONE = "b-tag--info";\n')], None, None, [(TP3, A, "认不出")]),
    ("P09", [(CARD, P_CARD_INFO, '<span className={CLS}>{q.supplierName}</span>'), (CARD, APPEND, '\nconst CLS = "b-tag b-tag--info";\n')], None, None, [(TP4, A, "不是直接写在标签的 className 上")]),
    ("P10", PROBE, NEW, 'export const P = () => <span className="b-tag b-tag--info">x</span>;\n', [(TP5, A, "__probe-tags.tsx")]),
    ("P11", PROBE_NOTE, NEW, "// 这里不用标签，只是注释里提到 b-tag 和 .b-tag--info\nexport const N = () => null;\n", 等价),
    ("P12", CARD, '<span className="b-tag b-tag--success">答复</span>', '<span className={["b-tag", "b-tag--success"].join(" ")}>答复</span>', [(TP3, A, "认不出")]),
    ("P13", DETAIL, P_SIGNED, '<span className={`b-tag ${true ? "b-tag--" + "success" : ""}`}>已电子签名</span>', [(TP3, A, "标签没带色调的变体类")]),  # 第十二轮：字面量用加号拼的认得了（同 X26），拼出来是真的；三元另一支没带色调类
    ("P14", DETAIL, P_SIGNED, '<span className={"b-tag b-tag--success"}>已电子签名</span>', 等价),
    ("P15", DETAIL, P_DETAIL_TERNARY, '`b-tag ${c.type === "question" ? `b-tag--info` : "b-tag--warning"}`', 等价),
    ("P16", DETAIL, P_SIGNED, '<span className="ml-1 b-tag b-tag--success">已电子签名</span>', 等价),
    ("P17", DETAIL, P_DETAIL_TERNARY, '`b-tag ${c.type === "question" ? (c.reply ? "b-tag--info" : "") : "b-tag--warning"}`', [(TP3, A, "没带色调的变体类")]),
    ("P18", DETAIL, P_SIGNED, '<span className={c.reply ? "b-tag b-tag--success" : "b-tag b-tag--info"}>已电子签名</span>', 等价),
    ("P19", DETAIL, P_DETAIL_TERNARY, '`b-tag ${c.type === "question" ? "b-tag--info" : ""}${c.reply ? " ml-1" : ""}`', [(TP3, A, "没带色调的变体类")]),
    ("P20", DETAIL, P_SIGNED, '<span className={"b-tag  b-tag--success "}>已电子签名</span>', 等价),
    ("P22", CARD, APPEND, '\nexport const propsBag = { className: "b-tag b-tag--info" };\n', [(TP4, A, "不是直接写在标签的 className 上")]),
    ("P23", CARD, APPEND, "\n// <span className=\"b-tag\">注释里写的</span>\n", 等价),
    ("P24", PROBE, NEW, 'const C = "b-tag b-tag--info";\nexport const P = () => <span className={C}>x</span>;\n', [(TP5, A, "__probe-tags.tsx")]),
    ("P26", DETAIL, P_SIGNED, '<span className={`b-tag b-tag--${tone}`}>已电子签名</span>', [(TP3, A, "认不出")]),
    ("P27", DETAIL, P_SIGNED, '<span className={c.reply ? "b-tag b-tag--success" : ""}>已电子签名</span>', 等价),
    ("P28", DETAIL, P_DETAIL_TERNARY, '`b-tag ${c.type === "question" ? "" : "b-tag--warning"}`', [(TP3, A, "没带色调的变体类")]),
    ("P29", DETAIL, P_SIGNED, '<span className={(`b-tag b-tag--success`)}>已电子签名</span>', 等价),
    ("P31", CARD, APPEND, '\nexport const el = React.createElement("span", { className: "b-tag b-tag--info" });\n', [(TP4, A, "不是直接写在标签的 className 上")]),
    ("P33", CARD, APPEND, '\nconst NOTE = "b-tag--info";\n', [(TP4, A, "不是直接写在标签的 className 上")]),
    ("P34", CARD, APPEND, '\nconst x = "b-tags b-tagx";\n', 等价),
    # ── H：提交页草稿恢复提示条 ──
    ("H01", SUBMIT, H_SPAN, '<span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H02", SUBMIT, H_SPAN, '<span className="text-[var(--fg-3)] text-xs">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H03", SUBMIT, H_WRAP, H_WRAP.replace('gap-3">', 'gap-3 text-[var(--fg-3)]">'), [(TH6, A, "不带自己的文字颜色")]),
    ("H04", SUBMIT, H_SPAN, '<span className="text-xs"><span className="text-[var(--fg-3)]">' + H_TEXT + "</span></span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H05", SUBMIT, H_DISCARD, H_DISCARD + '\n                      <span className="text-xs text-[var(--fg-2)]">另一句辅助小字</span>', [(TH6, A, "不带自己的文字颜色")]),
    ("H06", SUBMIT, H_SPAN, '<span className="text-xs" style={{ color: "var(--fg-3)" }}>' + H_TEXT + "</span>", [(TH6, A, "不写内联样式")]),
    ("H07", SUBMIT, H_SPAN, '<span className="text-xs">草稿只存了报价等文字，标书文件要重新选</span>', 等价),
    ("H08", SUBMIT, H_SPAN, '<span className="text-xs text-left text-balance">' + H_TEXT + "</span>", 等价),
    ("H09", SUBMIT, H_SPAN, '<span className="text-xs sm:text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H10", SUBMIT, H_SPAN, '<span className="text-xs text-red-600">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H13", SUBMIT, H_DISCARD, '<SpButton variant="xs" className="text-[var(--fg-3)]" onClick={discardRecovery}>丢弃</SpButton>', [(TH6, A, "不带自己的文字颜色")]),
    ("H15", SUBMIT, H_ALERT, H_ALERT_SELFCLOSED, [(TH6, A, "提示条里还有内容")]),
    ("H16", SUBMIT, H_WRAP, H_WRAP.replace('gap-3">', 'gap-3 mt-1">'), 等价),
    ("H17", SUBMIT, H_SPAN, '<p className="text-xs">' + H_TEXT + "</p>", 等价),
    ("H18", SUBMIT, H_SPAN, '<span className="text-xs text-(--fg-3)">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H19", SUBMIT, H_SPAN, '<span className="text-[color:var(--fg-3)] text-xs">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H20", SUBMIT, H_SPAN, '<span className="text-[11px]">' + H_TEXT + "</span>", 等价),
    ("H21", SUBMIT, H_SPAN, '<span className="text-[length:0.7rem] text-xs sm:text-center">' + H_TEXT + "</span>", 等价),
    ("H22", SUBMIT, H_SPAN, "<span className={`text-xs ${extra}`}>" + H_TEXT + "</span>", [(TH6, A, "写法认不出")]),
    ("H23", SUBMIT, H_SPAN, "<span className='text-xs'>" + H_TEXT + "</span>", 等价),
    ("H24", SUBMIT, H_SPAN, '<span className="text-xs [&:hover]:text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H25", SUBMIT, H_SPAN, '<span className="text-xs data-[state=open]:text-sm">' + H_TEXT + "</span>", 等价),
    ("H26", SUBMIT, H_SPAN, '<span className="text-xs hover:text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("H27", SUBMIT, H_SPAN, '<span className="text-sm text-right">' + H_TEXT + "</span>", 等价),
    ("H29", [(SUBMIT, H_SHOW, H_SHOW_WRAPPED), (SUBMIT, H_END, H_END_WRAPPED)], None, None, 等价),
    # ── A：提示条根节点的文字色（提交页的小字继承的那一条）──
    ("A01", [(BIDS, A_READABLE, ""), (BIDS, A_INFO, A_READABLE + A_INFO)], None, None, [(TA7, A, "排在最后")]),
    ("A02", BIDS, A_READABLE, "", [(TA7, A, "排在最后")]),
    ("A03", BIDS, A_READABLE, ".b-alert--readable { color: #67c23a; }\n", [(TA7, A, "排在最后")]),
    ("A04", BIDS, APPEND, "\n.b-alert--success { color: #67c23a; }\n", [(TA7, A, "排在最后")]),
    ("A05", BIDS, APPEND, "\n.b-alert { color: #909399; }\n", [(TA7, A, "排在最后")]),
    ("A06", BIDS, APPEND, "\n@media (min-width: 1px) { .b-alert--success { color: #67c23a; } }\n", [(TA7, A, "排在最后")]),
    ("A08", BIDS, A_SUCC, ".b-alert--success { background: #f0f9eb; color: #67c23a !important; }\n", [(TA7, A, "前面只有四个色调")]),
    ("A09", BIDS, A_SUCC, ".b-alert--success { background: #f0f9eb; color: #67c23a; -webkit-text-fill-color: #67c23a; }\n", [(TA7, A, "前面只有四个色调")]),
    ("A10", [(BIDS, A_READABLE, ""), (BIDS, A_SUCC, A_READABLE + A_SUCC)], None, None, [(TA7, A, "排在最后")]),
    ("A11", GLOBAL, APPEND, "\n.b-alert--success { color: #67c23a; }\n", [(TA7, A, "前面只有四个色调")]),
    ("A12", BIDS, APPEND, "\n.b-alert--success { &:hover { color: #67c23a; } }\n", [(TA7, A, "排在最后")]),
    ("A13", BIDS, APPEND, "\n.b-alert--readable { color: #67c23a; }\n", [(TA7, A, "排在最后")]),
    ("A14", BIDS, A_READABLE, "@media print {\n" + A_READABLE + "}\n", [(TA7, A, "顶层")]),
    ("A15", BIDS, A_READABLE, ".b-alert.b-alert--success { color: #67c23a; }\n" + A_READABLE, [(TA7, A, "前面只有四个色调")]),
    ("A16", BIDS, A_INFO, ".b-alert.b-alert--info    { background: #f4f4f5; color: #909399; }\n", [(TA7, A, "前面只有四个色调")]),
    ("A17", BIDS, APPEND, "\n.b-alert--success:hover { color: #67c23a; }\n", [(TA7, A, "排在最后")]),
    ("A18", [(BIDS, A_INFO, ".b-alert--info, .b-alert--warning { background: #f4f4f5; color: #909399; }\n"), (BIDS, A_WARN, "")], None, None, [(TA7, A, "前面只有四个色调")]),
    ("A19", BIDS, A_READABLE, "@layer x {\n" + A_READABLE + "}\n", [(TA7, A, "顶层")]),
    ("A20", BIDS, A_INFO + A_INFO_TITLE + A_WARN, A_WARN + A_INFO_TITLE + A_INFO, 等价),
    ("A21", BIDS, A_SUCC, ".b-alert--success { background: #f0f9eb; color: #5cb85c; }\n", 等价),
    ("A22", BIDS, A_READABLE, ".b-alert--readable { color: var(--foreground); padding: 4px; }\n", 等价),
    ("A23", BIDS, APPEND, "\n.b-alert--success .b-alert-title { color: #67c23a; }\n", 等价),
    ("A24", BIDS, APPEND, "\n.b-alert-body { color: inherit; }\n", 等价),
    ("A25", BIDS, APPEND, "\n.b-alerts { color: red; }\n.xb-alert--success { color: red; }\n", 等价),
    ("A26", BIDS, APPEND, "\n.b-alert { --probe: 1; }\n", 等价),
    ("A27", BIDS, A_READABLE, ".b-alert--readable {\n  color:\n    var(--foreground) ;\n}\n", 等价),
    ("A28", BIDS, A_READABLE, A_READABLE + A_READABLE, 等价),
    ("A29", BIDS, A_INFO, "@media (min-width: 1px) {\n" + A_INFO + "}\n", 等价),
    ("A30", BIDS, APPEND, "\n/* .b-alert--success { color: #67c23a; } */\n", 等价),
    ("A31", BIDS, A_READABLE, ".b-alert--readable { color: var(--foreground) !important; }\n", 等价),
    ("A32", BIDS, A_READABLE, ".b-alert--readable { -webkit-text-fill-color: var(--foreground); }\n", 等价),
    ("A33", BIDS, A_READABLE, "@media (min-width: 1px) { .b-alert--success { color: #67c23a; } }\n" + A_READABLE, 等价),
    ("A34", BIDS, A_READABLE, ".b-alert--readable { color: var(--foreground); -webkit-text-fill-color: #67c23a; }\n", [(TA7, A, "排在最后")]),
    ("A35", BIDS, APPEND, "\n.b-alert-body { color: #67c23a; }\n", [(TA7, A, "放正文的容器")]),
    ("A36", BIDS, APPEND, "\n.b-alert--success .b-alert-body { color: #67c23a; }\n", [(TA7, A, "放正文的容器")]),
    ("A37", GLOBAL, APPEND, "\n.b-alert .b-alert-body { color: #67c23a; }\n", [(TA7, A, "放正文的容器")]),
    # ── R：第二位评审者（review-136i-b）照上一版用例手写的 101 个 ──
    #    原样搬过来，按现在的用例重定指望：上一版漏网的现在指望挂；上一版误报的记作等价；口径外的记作等价并写明。
    #    样式表：注释的几种写法（上一版抓不住的）
    ("R01", BIDS, APPEND, "\n.b-tag--danger {/* 说明 */ color: #f56c6c /* 旧色 */}\n", [(TS1, A, "{/* 说明 */ color: #f56c6c /* 旧色 */}")]),
    ("R01b", BIDS, APPEND, "\n.b-tag {/* 说明 */ color: #909399 /* 旧色 */}\n", [(TS1, A, ".b-tag {/* 说明 */ color: #909399 /* 旧色 */}")]),
    ("R01c", BIDS, APPEND, "\n.b-tag--danger {/* 说明 */ color: #f56c6c; }\n.x { padding: 0 /* 旧色 */}\n", [(TS1, A, "{/* 说明 */ color: #f56c6c; }")]),
    ("R01d", BIDS, APPEND, "\n.b-tag--danger { color: #f56c6c /* 旧色 */}\n", [(TS1, A, "#f56c6c")]),
    ("R02", BIDS, APPEND, "\n.b-tag--danger { color/* 说明 */: #f56c6c }\n", [(TS1, A, "紧贴着字母")]),
    ("R02b", BIDS, C_BASE_COLOR, "  color: var(--foreground); color/* 备用 */: #909399;\n}\n", [(TS1, A, "紧贴着字母")]),
    ("R02c", BIDS, APPEND, "\n.b-tag--danger { -webkit-text-fill-color/* 说明 */: #f56c6c }\n", [(TS1, A, "紧贴着字母")]),
    ("R21", BIDS, APPEND, "\n.b-tag--info { --foreground: var(--fg-3); }\n", [(TS1, A, "--foreground")]),
    ("R03a", BIDS, APPEND, "\n.b-tag--danger/* 说明 */ { color: #f56c6c }\n", [(TS1, A, "紧贴着字母")]),
    ("R03b", BIDS, APPEND, "\n.b-tag--dan/**/ger { color: #f56c6c; }\n", [(TS1, A, "紧贴着字母")]),
    ("R03c", BIDS, APPEND, "\n.b-tag--danger/**/ { color: #f56c6c }\n", [(TS1, A, "紧贴着字母")]),
    ("R03d", BIDS, APPEND, "\n.b-tag--danger /* 说明 */ { color: #f56c6c }\n", [(TS1, A, "#f56c6c")]),
    ("R03e", BIDS, C_DANGER, ".b-tag--danger/* 说明 */  { background: #fef0f0; border-color: #fde2e2; color: #f56c6c }\n", [(TS1, A, "紧贴着字母")]),
    ("R03f", GLOBAL, APPEND, "\n.card-header .b-tag--warning/* 对齐用 */ { color: #e6a23c; }\n", [(TS1, A, "紧贴着字母")]),
    ("R36", BIDS, APPEND, "\n.b-tag--danger {/**/ color: #f56c6c /* 旧色 */}\n", [(TS1, A, "{/**/ color: #f56c6c")]),
    ("R36b", BIDS, APPEND, "\n.b-tag {/* 说明 */ color: #909399 !important /* 旧色 */}\n", [(TS1, A, "{/* 说明 */ color: #909399 !important")]),
    ("R37", BIDS, C_BASE_COLOR, "  color: var(--foreground);\n  padding/* a { b */: 0;\n}\n", [(TS1, A, "紧贴着字母")]),
    ("R38", BIDS, APPEND, "\n@media (min-width: 1px) {/* 小屏 */\n  .b-tag--danger { color: #f56c6c; }\n/* 收尾 */}\n", [(TS1, A, "{/* 小屏 */")]),
    ("R39", BIDS, APPEND, "\n.b-tag--danger { -webkit-text-fill-color/* 说明 */: #f56c6c; color: var(--foreground) }\n", [(TS1, A, "紧贴着字母")]),
    #    样式表：上一版误报的写法（记作等价）
    ("R10", BIDS, APPEND, "\n.cq-reply > span:not(.b-tag) { color: var(--foreground); }\n", 等价),
    ("R11", BIDS, APPEND, "\n.card-header:has(.b-tag) { color: var(--fg-2); }\n", 等价),
    ("R12", BIDS, APPEND, '\n.b-tag--success::before { content: "●"; color: #67c23a; }\n', 等价),
    ("R12b", BIDS, APPEND, "\n.b-tag--success .ico { color: #67c23a; }\n", 等价),
    ("R13", BIDS, C_INFO, ".b-tag--info    { background-color: #f4f4f5; border-color: #e9e9eb; }\n", 等价),
    ("R14", BIDS, C_INFO, ".b-tag--info    { background: #f4f4f5; border: 1px solid #e9e9eb; }\n", 等价),
    ("R14b", BIDS, C_INFO, ".b-tag--info    { background: #f4f4f5; }\n.b-tag--info    { border-color: #e9e9eb; }\n", 等价),
    ("R15", [(BIDS, C_INFO + C_WARN + C_SUCC + C_DANGER, ""), (BIDS, C_BASE_COLOR, NESTED_TONES)], None, None, 等价),
    ("R16", [(BIDS, TAG_RULES, ""), (GLOBAL, APPEND, "\n" + TAG_RULES)], None, None, 等价),
    ("R25", GLOBAL, APPEND, '\n.x-copy-tip::before { content: "/*"; }\n', 等价),  # 后面再没有注释结尾：吃不掉什么
    ("R26", BIDS, C_BASE_OPEN, ".b-tag {\n  display: inline-flex; align-items: center; height: 26px; padding: 0 10px; gap: 4px; vertical-align: middle;\n", 等价),
    ("R27", BIDS, APPEND, "\n.b-tag { font-weight: 700; letter-spacing: 0.01em; }\n", 等价),
    ("R28", BIDS, APPEND, "\n// .b-tag--danger { color: #f56c6c }\n", 等价),
    ("R29", SHARED, APPEND, "\n@media (max-width: 640px) {/* 手机 */\n  .x { color: red; }\n}\n", 等价),
    #    样式表：口径外的几条（记作等价，见文件头）；按设计拦下的一条（挪进 @layer）
    ("R03", BIDS, APPEND, "\n.b-tag { -webkit-text-stroke: 1.2px #909399; }\n", 等价),
    ("R04", BIDS, APPEND, "\n.b-tag { opacity: 0.45; }\n", 等价),
    ("R09", BIDS, APPEND, "\n.card-header > span { color: #909399; }\n", 等价),
    ("R07", BIDS, APPEND, '\n[class*="b-tag"] { color: #909399; }\n', 等价),
    ("R24", BIDS, APPEND, "\n.b-\\74 ag--danger { color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),  # 第十轮起认得类名里的转义（评审者第五批 B70 同族）；标签那边同时挂在「自带颜色的手写类」上
    ("R35", BIDS, C_BASE_COLOR, "  color: var(--foreground)/* a { b */;\n}\n", 等价),  # 注释开头前面是右括号，去注释认得它、去得掉
    ("R17", [(BIDS, C_INFO, "@layer components {\n" + C_INFO), (BIDS, C_DANGER, C_DANGER + "}\n")], None, None, [(TS2, A, "变体规则还在")]),
    #    页面：标签上的工具类、内联样式、清单
    ("R05", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success !text-[#67c23a]">已电子签名</span>', [(TP3, A, "带 ! 的文字颜色")]),
    ("R05b", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success text-[#67c23a]!">已电子签名</span>', [(TP3, A, "带 ! 的文字颜色")]),
    ("R05c", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success text-[#67c23a]">已电子签名</span>', 等价),  # 不带 ! 的压不过基础类那条规则
    ("R05d", SUBMIT, P_SUBMIT_TERNARY, P_SUBMIT_TERNARY[:-1] + ' !text-[var(--fg-3)]`', [(TP3, A, "带 ! 的文字颜色")]),
    ("R40a", NOTE_FILE, NEW, "export const TAG_ROW_HEIGHT = 24; // 与 b-tag 同高\n", 等价),
    ("R40b", [(NOTE_FILE, NEW, "export const TAG_ROW_HEIGHT = 24; // 与 b-tag 同高\n"), (TEST, LIST_END, ADD_LIST_NOTE)], None, None, [(TP5, A, "tag-align-note.tsx")]),  # 只在注释里提到标签的文件加进了清单：清单与全门户对不上
    ("R41a", ANCHOR_FILE, NEW, 'export const TAG_SELECTOR = ".b-tag";\n', [(TP5, A, "tag-anchor.ts")]),
    ("R41b", [(ANCHOR_FILE, NEW, 'export const TAG_SELECTOR = ".b-tag";\n'), (TEST, LIST_END, ADD_LIST_ANCHOR)], None, None, [(TP4, A, "不是直接写在标签的 className 上")]),
    ("R42", NOTE_FILE, NEW, 'export const N = () => <>{/* <span className="b-tag">注释里写的</span> */}<i /></>;\n', 等价),
    ("R43", NEW_JSX, NEW, 'export const T = () => <span className="b-tag">x</span>;\n', [(TP5, A, "new-tag.jsx")]),
    ("R44", [(BID_TAG_FILE, NEW, 'export const BidStatusTag = ({ tone }: { tone: "info" | "warning" }) => (\n  <span className={`b-tag ${tone === "info" ? "b-tag--info" : "b-tag--warning"}`}>x</span>\n);\n'), (TEST, LIST_END, ADD_LIST_BID)], None, None, 等价),
    ("R45", DETAIL, P_SIGNED, '<span class="b-tag b-tag--success">已电子签名</span>', [(TP4, A, "不是直接写在标签的 className 上")]),
    ("R46", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success" style={{ color: "#67c23a" }}>已电子签名</span>', [(TP3, A, "内联样式")]),
    ("R47", [("src/components/clarification/tender-clarification-card.tsx", MOVE, CARD)], None, None, [(TP3, A, "清单里的文件不在了")]),
    #    提交页草稿恢复提示条
    ("R60", SUBMIT, H_SPAN, '<span className="text-xs !text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("R61", SUBMIT, H_SPAN, '<span className="text-xs sm:!text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("R91a", SUBMIT, H_SPAN, '<span className="text-xs [color:var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("R91b", SUBMIT, H_SPAN, '<span className="text-xs [-webkit-text-fill-color:var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("R63", SUBMIT, H_SPAN, '<span className="sp-error-desc">' + H_TEXT + "</span>", [(TH6, A, "自带文字颜色的手写类")]),  # 按设计拦下：手写类的对比度这份用例量不了
    ("R63b", SUBMIT, H_SPAN, '<span className="file-hint">' + H_TEXT + "</span>", [(TH6, A, "自带文字颜色的手写类")]),  # 同上（这一个量着约 6:1，要用就在用例里放行）
    ("R71", [(SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, H_DRAFT_NEW + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("R70", SUBMIT, H_BODY, '<div className="b-alert-body text-[var(--fg-3)]">', [(TH6, A, "不带自己的文字颜色")]),
    ("R69", [(SUBMIT, H_SPAN, ""), (SUBMIT, H_END, '                </BAlert>\n              )}\n              {showRecovery && <p className="mb-5 text-xs text-[var(--fg-3)]">草稿仅含报价等文字信息，标书文件需重新选择</p>}\n              {sccaReason')], None, None, 等价),  # 口径外：挪到提示条外面就不是提示条的小字了
    ("R74", SUBMIT, H_SPAN, '<span className="text-xs opacity-40">' + H_TEXT + "</span>", [(TH6, A, "不带透明度")]),  # 第十轮起按设计拦下（评审者第五批 B51）：整段变淡，和文字颜色变浅是一个效果
    ("R75b", SUBMIT, H_SUCCESS_CN, 'className="mb-5 [&_span]:!text-[var(--fg-3)]"\n' + " " * 18 + H_ALERT_CN, [(TH6, A, "不带自己的文字颜色")]),
    ("R62", SUBMIT, H_SPAN, '<span className="text-xs text-[var(--fg-3)]!">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("R62b", SUBMIT, H_SPAN, '<span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("R75", SUBMIT, H_SUCCESS_CN, 'className="mb-5 [&_span]:text-[var(--fg-3)]"\n' + " " * 18 + H_ALERT_CN, [(TH6, A, "不带自己的文字颜色")]),
    ("R68b", SUBMIT, H_SPAN, '<span className="text-xs">草稿只存了报价等文字，标书文件要重新选</span>', 等价),
    ("R78", SUBMIT, H_SPAN, '{true && <span className="text-xs">' + H_TEXT + "</span>}", 等价),
    ("R68", SUBMIT, H_ALERT_CN, H_ALERT_CN.replace("检测到本地草稿", "发现本地草稿"), 等价),
    ("R64", SUBMIT, H_SPAN, '<span className="text-xs text-shadow-sm">' + H_TEXT + "</span>", 等价),
    ("R81b", SUBMIT, H_SPAN, '<span className="text-xs text-stroke-1">' + H_TEXT + "</span>", 等价),
    ("R65", SUBMIT, H_SPAN, '<span className="text-[calc(0.75rem+1px)]">' + H_TEXT + "</span>", 等价),
    ("R66", SUBMIT, H_SPAN, '<span className="text-[12px/1.5]">' + H_TEXT + "</span>", 等价),
    ("R67", SUBMIT, H_SPAN, '<span className="text-(length:--fs-hint)">' + H_TEXT + "</span>", 等价),
    ("R82", SUBMIT, H_SPAN, '<span className="text-xs!">' + H_TEXT + "</span>", 等价),
    ("R84", SUBMIT, H_SPAN, '<span className="text-xs @md:text-sm text-pretty text-ellipsis">' + H_TEXT + "</span>", 等价),
    ("R67b", SUBMIT, H_SPAN, '<span className="text-xs text-(color:var(--fg-3))">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),  # 这一个类 Tailwind 4.3 并不生成：用例认不出它，按颜色报
    ("R93", SUBMIT, H_SPAN, '<span className="text-xs text-[color:var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    #    页面类名的各种写法（都报「认不出」），小字的其余几种写法
    ("R50", DETAIL, P_SIGNED, span('{"b-tag b-tag--success" as const}'), [(TP3, A, "认不出")]),
    ("R51", DETAIL, P_SIGNED, '<span className={x && "b-tag b-tag--success"}>已电子签名</span>', [(TP3, A, "认不出")]),
    ("R52", DETAIL, P_SIGNED, span('{x ?? "b-tag"}'), [(TP3, A, "认不出")]),
    ("R53", DETAIL, P_SIGNED, span("{cls!}"), 等价),  # 口径外：类名整个在变量里、本文件里又没有写到标签的字面量，这份用例认不出它是标签
    ("R54", DETAIL, P_SIGNED, span("{cls.info}"), 等价),  # 同上
    ("R55", DETAIL, P_SIGNED, '<span {...{ className: "b-tag b-tag--success" }}>已电子签名</span>', [(TP4, A, "不是直接写在标签的 className 上")]),
    ("R56", CARD, APPEND, '\nexport const el2 = React.createElement("span", { className: "b-tag" });\n', [(TP4, A, "不是直接写在标签的 className 上")]),
    ("R57", DETAIL, P_SIGNED, span('{"b-tag\\u0020ml-1"}'), [(TP3, A, "没带色调的变体类")]),  # 转义写的空格：认得出，只是没带变体
    ("R58", DETAIL, P_SIGNED, span('{x ? "b-tag b-tag--success" : ""}'), 等价),
    ("R83a", SUBMIT, H_SPAN, hint("text-xs text-current"), 等价),
    ("R83b", SUBMIT, H_SPAN, hint("text-xs text-inherit"), 等价),
    ("R83c", SUBMIT, H_SPAN, hint("text-xs print:text-black"), [(TH6, A, "不带自己的文字颜色")]),
    ("R83d", SUBMIT, H_SPAN, hint("text-xs text-(--fg-3)!"), [(TH6, A, "不带自己的文字颜色")]),
    ("R83e", SUBMIT, H_SPAN, hint("text-xs sm:[color:var(--fg-3)]"), [(TH6, A, "不带自己的文字颜色")]),
    ("R83f", SUBMIT, H_SPAN, hint("text-[length:12px]"), 等价),
    ("R83g", SUBMIT, H_SPAN, hint("text-[12px]/5"), 等价),
    ("R53b", [(DETAIL, P_SIGNED, span("{cls!}")), (DETAIL, APPEND, '\nconst cls = { info: "b-tag b-tag--success" };\n')], None, None, [(TP4, A, "不是直接写在标签的 className 上")]),
    ("R54b", [(DETAIL, P_SIGNED, span("{cls.info}")), (DETAIL, APPEND, '\nconst cls = { info: "b-tag b-tag--success" };\n')], None, None, [(TP4, A, "不是直接写在标签的 className 上")]),
    ("R83h", SUBMIT, H_SPAN, hint("text-xs/4"), 等价),
    ("R83i", SUBMIT, H_SPAN, hint("text-sm/6"), 等价),
    ("R83j", SUBMIT, H_SPAN, hint("text-xs leading-5"), 等价),
    # ── X：这一版新加的检查各配几个 ──
    ("X01", BIDS, C_BASE_COLOR, "  color: var(--foreground);\n  @media (hover: hover) { color: #909399; }\n}\n", [(TS1, A, "#909399")]),
    ("X02", BIDS, APPEND, "\n.b-tag { @media (min-width: 1px) { color: #909399; } }\n", [(TS1, A, "顶层")]),
    ("X03", BIDS, APPEND, "\n.b-tag--success { @media (hover: hover) { background: #e6f4dc; } }\n", 等价),
    ("X04", BIDS, APPEND, "\n.b-tag { --foreground: var(--fg-3); }\n", [(TS1, A, "--foreground")]),
    ("X05", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success sm:!text-[#67c23a]">已电子签名</span>', [(TP3, A, "带 ! 的文字颜色")]),
    ("X06", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success text-xs/4 text-shadow-sm text-[#67c23a]">已电子签名</span>', 等价),
    ("X07", BIDS, A_SUCC, ".b-alert--success { --foreground: var(--fg-3); background: #f0f9eb; color: #67c23a; }\n", [(TA7, A, "前面只有四个色调")]),
    ("X08", SUBMIT, H_WRAP, H_WRAP.replace('gap-3">', 'gap-3 [&_span]:!text-[var(--fg-3)]">'), [(TH6, A, "不带自己的文字颜色")]),
    ("X09", SUBMIT, H_SPAN, '<span className="text-xs !sm:text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("X10", SUBMIT, H_SPAN, '<span className="text-xs text-[color:var(--fg-3)]!">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("X11", SUBMIT, H_SPAN, '<span className="text-xs text-[var(--muted-foreground)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("X12", SUBMIT, H_SPAN, '<span className="text-[length:var(--fs-hint)] text-pretty">' + H_TEXT + "</span>", 等价),
    ("X13", SUBMIT, H_SHOW, H_SHOW.replace("showRecovery && (", "showRecoveryX && ("), [(TH6, A, "找到草稿恢复提示条")]),
    ("X14", [(SUBMIT, H_SHOW, '              {showRecovery ? (\n                <BAlert\n'), (SUBMIT, H_END, "                </BAlert>\n              ) : null}\n              {sccaReason")], None, None, 等价),
    ("X15", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success !sm:text-[#67c23a]">已电子签名</span>', [(TP3, A, "带 ! 的文字颜色")]),
    ("X16", BIDS, APPEND, "\n.b-alert-body { -webkit-text-fill-color: var(--fg-3); }\n", [(TA7, A, "放正文的容器")]),
    ("X17", SUBMIT, H_SPAN, '{hasHint ? <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span> : null}", [(TH6, A, "不带自己的文字颜色")]),
    ("X18", NEW_JS, NEW, 'export const T = () => <span className="b-tag b-tag--info">x</span>;\n', [(TP5, A, "new-tag.js")]),
    ("X19", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success" {...rest}>已电子签名</span>', [(TP3, A, "展开了属性")]),  # 第五轮起按设计拦下（第二轮评审 N33）：标签上展开属性，里面的类名、样式认不出
    ("X20", BIDS, APPEND, "\n.b-tag--danger {/* 说明 */ color: #f56c6c /* 旧色 */ }\n", [(TS1, A, "#f56c6c")]),  # 注释结尾和右花括号之间隔着空格：不成 JSX 注释，照常按值抓
    ("X21", BIDS, APPEND, "\n.b-alert-body { -webkit-text-fill-color: inherit; }\n", 等价),
    ("X22", BIDS, APPEND, "\n.b-alert-body { color: currentColor; }\n", 等价),
    ("X23", SUBMIT, H_SPAN, '<span className="text-xs text-[color:inherit]">' + H_TEXT + "</span>", 等价),
    ("X24", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success" style={{ marginTop: 4 }}>已电子签名</span>', [(TP3, A, "内联样式")]),
    ("X25", DETAIL, P_SIGNED, '<span className={clsx("b-tag", "b-tag--success")}>已电子签名</span>', [(TP3, A, "认不出")]),
    ("X26", DETAIL, P_SIGNED, '<span className={"b-tag" + " b-tag--success"}>已电子签名</span>', 等价),  # 第十一轮起认得字面量用加号拼的类名（第三位评审者的 C1 同族），拼出来是标签自己的类
    ("X27", SUBMIT, H_SPAN, "<span className={undefined}>" + H_TEXT + "</span>", [(TH6, A, "认不出")]),
    ("X28", SUBMIT, H_ALERT, "                >\n                  草稿仅含报价等文字信息，标书文件需重新选择\n                </BAlert>\n", [(TH6, A, "提示条里还有内容")]),
    ("X29", SUBMIT, H_ROOT_OPEN, H_ROOT_OPEN[:-1] + ' style={{ color: "var(--fg-3)" }}>', [(TH6, A, "不写内联样式")]),  # 提示条根节点上写内联样式
    ("X30", SUBMIT, H_ROOT_OPEN, root_tail("!text-[var(--fg-3)]"), [(TH6, A, "不带自己的文字颜色")]),  # 根节点类名里拼进去的字面部分带 ! 的文字颜色
    ("X31", SUBMIT, H_ROOT_OPEN, root_tail("text-[var(--fg-3)]"), 等价),  # 不带 ! 的压不过可读修饰类那条规则
    #    第二轮（全量跑出 9 个存活、5 处误报以后）补的
    ("X32", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success [color:#67c23a]!">已电子签名</span>', [(TP3, A, "带 ! 的文字颜色")]),
    ("X33", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success [color:#67c23a]">已电子签名</span>', 等价),  # 不带 ! 的压不过基础类那条规则
    ("X34", SUBMIT, H_SPAN, '<span className="text-xs [-webkit-text-fill-color:inherit]">' + H_TEXT + "</span>", 等价),
    wrap_mid("X35", "text-[var(--fg-3)]!", [(TH6, A, "不带自己的文字颜色")]),  # 外面那层带 ! 后缀的文字颜色：压得过提示条根节点自己的文字色
    wrap_mid("X36", "[&_span]:text-[var(--fg-3)]", [(TH6, A, "不带自己的文字颜色")]),  # 外面那层给里面的元素设颜色
    ("X37", [(SUBMIT, H_SHOW, '              {showRecovery && (\n                <div className={wrapCls}>\n                <BAlert\n'), (SUBMIT, H_END, H_END_WRAPPED)], None, None, [(TH6, A, "认不出")]),
    wrap_mid("X38", "*:[color:var(--fg-3)]", [(TH6, A, "不带自己的文字颜色")]),
    wrap_mid("X39", "[&]:text-[var(--fg-3)]", 等价),  # [&]: 说的是这一层自己：压不过提示条根节点自己的文字色
    ("X41", BIDS, C_BASE_COLOR, "  color: var(--foreground); &:focus-visible { color: #909399; }\n}\n", [(TS1, A, "#909399")]),
    ("X42", BIDS, APPEND, '\n.x { content: "a /* b"; }\n.b-tag--danger { color: #f56c6c; }\n/* 尾注 */\n', [(TS1, A, '.x { content: "a /* b"')]),
    ("X43", BIDS, APPEND, '\n.x { content: "/* 样例 */"; }\n', 等价),  # 斜杠星号和它的结尾在同一个字符串里：只吃掉字符串里的一段，规则不少
    ("X44", BIDS, APPEND, '\n.x { content: "*/"; }\n.y { /* 注释 */ color: red }\n', 等价),
    ("X46", DETAIL, P_DETAIL_TERNARY, '`b-tag ${c.type === "question" ? "b-tag--info" : "b-tag--warning"} !text-[#67c23a]`', [(TP3, A, "带 ! 的文字颜色")]),  # 模板串最后一段字面里写的类
    ("X47", DETAIL, P_SIGNED, '<span className={`b-tag ${c.reply ? "b-tag--success" : "b-tag--"}info`}>已电子签名</span>', 等价),  # 最后一段字面里补上的变体类：算数
    ("X48", DETAIL, P_SIGNED, '<span className={`b-tag b-tag--${c.reply ? "success" : ""}info`}>已电子签名</span>', 等价),
    ("X49", DETAIL, P_SIGNED, '<span className={`b-tag b-tag--success ${c.reply ? "" : ""}ml-1`}>已电子签名</span>', 等价),
    ("X45", BIDS, C_BASE_COLOR, "  color: var(--foreground); @media (hover: hover) { .ico { color: #909399; } }\n}\n", 等价),  # 嵌在里面的规则管的是标签里面的子元素
    # ── Y：自己再过一遍样式表这一段（选择器、嵌套、字符串、声明的先后）补的 ──
    ("Y01", BIDS, APPEND, "\n.x:not(:is(.b-tag)) { color: #909399; }\n", 等价),  # :is() 嵌在 :not() 里：说的是别的元素
    ("Y02", BIDS, APPEND, "\n.x:is(:not(.y).b-tag--danger) { color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),
    ("Y03", BIDS, APPEND, '\n.x[data-x="a b"].b-tag--danger { color: #f56c6c; }\n', [(TS1, A, "#f56c6c")]),  # 属性选择器里带着空格
    ("Y04", BIDS, APPEND, "\n*.b-tag--danger { color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),
    ("Y05", BIDS, APPEND, "\n.b-tag--danger:nth-child(2) { color: #f56c6c; }\n", [(TS1, A, "#f56c6c")]),
    ("Y06", BIDS, APPEND, '\n.x { content: "\\"{"; }\n.b-tag--danger { color: #f56c6c; }\n', [(TS1, A, "#f56c6c")]),  # 字符串里转义的引号和花括号
    ("Y07", BIDS, APPEND, '\n@font-face { font-family: "X"; src: url(a.woff); }\n.b-tag--danger { color: #f56c6c; }\n', [(TS1, A, "#f56c6c")]),
    ("Y08", BIDS, C_BASE_COLOR, "  color: var(--foreground);\n}\n.b-tag{color:#909399}\n", [(TS1, A, "#909399")]),  # 不留空格
    ("Y09", BIDS, APPEND, "\n.b-tag { .parent & { color: #f56c6c; } }\n", [(TS1, A, "#f56c6c")]),  # & 写在后面
    ("Y10", BIDS, APPEND, '\n.x { content: "{/*"; }\n.b-tag--danger { color: #f56c6c; }\n.y { padding: 0 /* c */}\n', [(TS1, A, '.x { content: "{/*"; }')]),  # 字符串里的左花括号紧挨着斜杠星号
    ("Y11", BIDS, A_READABLE, ".b-alert--readable { color: #67c23a !important; color: var(--foreground); }\n", [(TA7, A, "排在最后")]),  # 带 !important 的压过后写的
    ("Y12", BIDS, A_READABLE, ".b-alert--readable { color: #67c23a; color: var(--foreground) !important; }\n", 等价),
    ("Y13", SUBMIT, H_SPAN, '<span className="text-xs text-[var(--fg-3)]/50">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),  # 带透明度修饰符的颜色
    ("Y14", SUBMIT, H_SPAN, '<span className="text-xs text-[color:var(--fg-3)]/50">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("Y15", SUBMIT, H_SPAN, '<span className="text-xs in-[.dark]:text-[var(--fg-3)]">' + H_TEXT + "</span>", [(TH6, A, "不带自己的文字颜色")]),
    ("Y16", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success text-[#67c23a]! sm:text-[var(--fg-3)]!">已电子签名</span>', [(TP3, A, "带 ! 的文字颜色")]),
    ("Y17", DETAIL, P_SIGNED, '<span className="b-tag b-tag--success text-[length:12px]!">已电子签名</span>', 等价),  # 带 ! 的字号
    ("Y18", BIDS, APPEND, '\n.b-tag--success { content: "; color: #67c23a;"; }\n', [(TS1, A, "#67c23a")]),  # 按设计多报：字符串里写着「分号 加 color」会被当成一条颜色声明（宁可多报）
    # ── K：共用的去注释那一份改了规矩，校准那条用例应当红 ──
    ("K01", HELPER, r"    .replace(/\{\/\*[\s\S]*?\*\/\}/g, instead)" + "\n", "", [(TC8, A, "左花括号紧挨注释开头")]),
    ("K02", HELPER, r"(?<![A-Za-z0-9*])", r"(?<![A-Za-z0-9])", [(TC8, A, "前面是星号的不算注释的开头")]),  # 斜杠星号前面是星号的不算：通配的 **/* 写法
    ("K03", HELPER, r"    .replace(/^[ \t]*\/\/.*$/gm, '')" + "\n", "", [(TC8, A, "整行的双斜杠注释去掉")]),
    ("K04", HELPER, r"(?<![A-Za-z0-9*])", "", [(TC8, A, "注释开头紧贴着字母")]),
    # ── Z：用例自己那一段「共用的去注释会吃掉哪里」的比较（改用例里的原文），校准用例应当红 ──
    ("Z01", [(TEST, "    if (commentStart(text, i)) {\n", "    if (false) {\n")], None, None, [(TZ9, A, "整行的双斜杠注释最先去掉")]),  # 比的那一边不认注释
    ("Z02", [(TEST, "      if (text[end] === '}' && text[i - 1] === '{' && at[at.length - 1] === i - 1) {\n        kept.pop();\n        at.pop();\n        i = end;\n      } else i = end - 1;\n", "      i = end - 1;\n")], None, None, [(TZ9, A, "去掉的只有注释本身")]),  # 不认 JSX 注释
    ("Z03", [(TEST, "      if (text[end] === '}' && text[i - 1] === '{' && at[at.length - 1] === i - 1) {\n", "      if (text[i - 1] === '{' && at[at.length - 1] === i - 1) {\n")], None, None, [(TZ9, A, "整段去不掉")]),  # 注释结尾没挨着右花括号也当 JSX 注释
    ("Z04", [(TEST, "    if (ch === '\"' || ch === \"'\") {\n", "    if (false) {\n")], None, None, [(TZ9, A, "写在字符串里的也一样")]),  # 比的那一边不认字符串
    ("Z05", [(TEST, "    else if (ch === text[at]) return i + 1;\n", "    else if (false) return i + 1;\n")], None, None, [(TZ9, A, "写在字符串里的也一样")]),  # 字符串收不了口
    ("Z06", [(TEST, "  if (!truth.closed) return { ...spotAt(raw, truth.openAt), what: truth.unclosed === 'string' ? '字符串没收口（样式表的字符串不能跨行）' : '注释到文件结尾没收口' };\n", "")], None, None, [(TZ9, A, "比不出东西来")]),  # 没收口也硬比
    ("Z07", [(TEST, "    if (truth.out[k] === got.out[k]) continue;\n", "    continue;\n")], None, None, [(TZ9, A, "吃掉的是中间一段")]),  # 不逐字比，只比长短：报不准行
    ("Z08", [(TEST, "  if (truth.out.length === got.out.length) return null;\n", "")], None, None, [(TZ9, A, "去掉的只有注释本身")]),  # 一样长也说对不上
    ("Z09", [(TEST, "    if (lineSlashesStart(text, i)) {\n", "    if (false) {\n")], None, None, [(TZ9, A, "整行的双斜杠：共用的去注释最先去掉")]),  # 比的那一边不去掉整行的双斜杠
    ("Z10", [(TEST, "    else if (ch === '\\n') return -1;\n", "")], None, None, [(TZ9, A, "报的是起头的那一行")]),  # 字符串可以跨行：去完注释的文本里没收口的引号被当成收了口，吃掉几行的那种写法起头那一行就报不准
    ("Z11", [(TEST, "    if (ch === '\\\\') i += 1;\n    else if (ch === text[at]) return i + 1;\n", "    if (ch === text[at]) return i + 1;\n")], None, None, [(TZ9, A, "字符串里转义的引号")]),  # 不认转义
    ("Z12", [(TEST, "    else if (ch === text[at]) return i + 1;\n", '    else if (ch === \'"\') return i + 1;\n')], None, None, [(TZ9, A, "单引号的字符串")]),  # 只有双引号收口
    # ── W：第二位评审者第二轮（对着 8 条的那一版用例）手写的 35 个，原样搬过来、逐条登记处置 ──
    #    样式表：注释里写着「左花括号加斜杠星号」——原文里有，共用的去注释第二步不跳真注释，中间的规则被整段吃掉
    ("N01", BIDS, C_DANGER, C_DANGER + "/* 参考：{/* */\n.b-tag { color: #909399; }\n.x-dummy { /* 说明 */}\n/* */\n", [(TS1, A, ".b-tag { color: #909399; }")]),
    ("N01c", BIDS, C_DANGER, C_DANGER + ".b-tag {/* 说明：{/* */ color: #909399 }\n.x-dummy { /* 说明 */}\n/* */\n", [(TS1, A, "{/* 说明：{/*")]),
    #    样式表：字符串的规矩和 CSS 不一样——CSS 里字符串到换行就作废：这种原文直接报「读不了」，不猜
    ("N02", BIDS, C_DANGER, C_DANGER + '.b-tag { --x: "\n  color: #909399 }\n.b-tag-y { --y: "\n" }\n', [(TS1, A, "没收口")]),
    ("N02b", BIDS, C_DANGER, C_DANGER + '.x-dummy { content: \\"\n.b-tag { color: #909399 }\n.x-dummy2 { content: " }\n', [(TS1, A, "没收口")]),
    #    样式表：嵌套规则、条件块后面直接写的声明（前面没有分号）——CSS 里合法、生效
    ("N57", BIDS, W_BASE_TAIL, "  border: 1px solid transparent; white-space: nowrap;\n  color: var(--foreground);\n  &.is-compact { padding: 0 4px }\n  color: #909399;\n}\n", [(TS1, A, "#909399")]),
    ("N57b", BIDS, A_READABLE, ".b-alert--readable { color: var(--foreground); & .x { padding: 0 } color: var(--fg-3); }\n", [(TA7, A, "排在最后")]),
    ("N57c", BIDS, W_BASE_TAIL, "  border: 1px solid transparent; white-space: nowrap;\n  color: var(--foreground);\n  @supports (display: block) { padding: 0 }\n  color: #909399;\n}\n", [(TS1, A, "#909399")]),
    #    样式表：标签上用自带文字颜色的手写类
    ("N05", [(BIDS, C_DANGER, C_DANGER + ".draft-dim { color: var(--fg-3); }\n"), (DETAIL, W_P_DANGER, '<span className="b-tag b-tag--danger draft-dim">重验签未通过（存档与签名不符）</span>')], None, None, [(TP3, A, "手写类")]),
    #    样式表：选择器写法
    ("N04", BIDS, C_DANGER, C_DANGER + "span:nth-child(1 of .b-tag) { color: #909399; }\n", [(TS1, A, "#909399")]),
    #    第 2 条：变体规则没了（对照）、四个色调改成同一种
    ("N03", [(BIDS, C_WARN, C_INFO), (BIDS, C_SUCC, C_INFO), (BIDS, C_DANGER, C_INFO)], None, None, [(TS2, A, "变体规则还在")]),
    ("F04", BIDS, C_DANGER, C_DANGER + ".x-dummy { padding: 0 /* 说明 */}\n", 等价),  # 误报候选：注释结尾紧挨右花括号、前面没有左花括号紧挨注释开头
    ("N02e", BIDS, APPEND, '.b-tag { --x: "\n  color: #909399 } "\n}\n', [(TS1, A, "没收口")]),  # 评审者写的是放在文件末尾
    ("N03b", [(BIDS, C_WARN, ".b-tag--warning { background: #f4f4f5; border-color: #e9e9eb; }\n"), (BIDS, C_SUCC, ".b-tag--success { background: #f4f4f5; border-color: #e9e9eb; }\n"), (BIDS, C_DANGER, ".b-tag--danger  { background: #f4f4f5; border-color: #e9e9eb; }\n")], None, None, [(TS2, A, "两两不同")]),
    ("F04b", BIDS, C_DANGER, ".b-tag--danger  { background: #fef0f0; border-color: #fde2e2; color: #f56c6c /* 旧色 */}\n", [(TS1, A, "#f56c6c")]),  # 评审者记作误报候选；这一条不只是加注释——变体规则里多了文字颜色，按值抓住
    ("F05", SHARED, APPEND, ".x-dummy { padding: 0 /* 说明 */}\n", 等价),  # 误报候选：别的样式表末尾一条无关规则（评审者那边报「少 1 个右花括号」，同输入在这里不复现）
    ("F09", [(BIDS, W_BASE_TAIL, "  border: 1px solid var(--tag-border, transparent); border-top-width: 1px; white-space: nowrap;\n  background: var(--tag-bg, transparent);\n  color: var(--foreground);\n}\n"), (BIDS, C_INFO, ".b-tag--info    { --tag-bg: #f4f4f5; --tag-border: #e9e9eb; }\n"), (BIDS, C_WARN, ".b-tag--warning { --tag-bg: #fdf6ec; --tag-border: #faecd8; }\n"), (BIDS, C_SUCC, ".b-tag--success { --tag-bg: #f0f9eb; --tag-border: #e1f3d8; }\n"), (BIDS, C_DANGER, ".b-tag--danger  { --tag-bg: #fef0f0; --tag-border: #fde2e2; }\n")], None, None, [(TS2, A, "底色还在")]),  # 评审者记作误报候选（行为不变的改写）；按设计拦下：底色、边框经变量转了一道，确认后改用例
    #    提交页：提示条根节点上用手写类
    ("N28", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".draft-alert { color: var(--fg-3); }\n"), (SUBMIT, H_ROOT_OPEN, H_ROOT_OPEN.replace('b-alert--readable${', 'b-alert--readable draft-alert${'))], None, None, [(TH6, A, "手写类")]),
    #    提交页：本文件组件的别的写法（memo()、forwardRef() 包着；转了一道）
    ("N29", [(SUBMIT, W_REACT_IMPORT, 'import { memo, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'const DraftHint = memo(() => <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + '</span>);\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N29b", [(SUBMIT, W_REACT_IMPORT, 'import { forwardRef, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'const DraftHint = forwardRef<HTMLSpanElement>(function DraftHint() {\n  return <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + '</span>;\n});\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N29c", [(SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'function DraftHintCore() {\n  return <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + '</span>;\n}\nconst DraftHint = DraftHintCore;\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    #    提交页：外面包着的几层——本文件组件包着（它的根节点给里面的元素设颜色）、全部后代选择器
    ("N43", wrap_tags("<DimWrap>", "</DimWrap>") + [(SUBMIT, H_DRAFT_FN, 'function DimWrap({ children }: { children: React.ReactNode }) {\n  return <div className="*:text-[var(--fg-3)]">{children}</div>;\n}\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N30", wrap_tags('<div className="**:text-[var(--fg-3)]">', "</div>"), None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N30b", wrap_tags('<div className="*:text-[var(--fg-3)]">', "</div>"), None, None, [(TH6, A, "不带自己的文字颜色")]),  # 对照
    ("N30c", wrap_tags('<div className="[&_div]:text-[var(--fg-3)]">', "</div>"), None, None, [(TH6, A, "不带自己的文字颜色")]),  # 对照
    #    提交页：别的写法——jsx() 调用造出来的元素
    ("N35", [(SUBMIT, W_REACT_IMPORT, W_REACT_IMPORT + '\nimport { jsx } from "react/jsx-runtime";'), (SUBMIT, H_SPAN, '{jsx("span", { className: "text-xs text-[var(--fg-3)]", children: "' + H_TEXT + '" })}')], None, None, [(TH6, A, "认不出")]),
    #    页面：标签上展开属性
    ("N33", [(DETAIL, W_P_DANGER, '<span className="b-tag b-tag--danger" {...dimProps}>重验签未通过（存档与签名不符）</span>'), (DETAIL, "export default function", 'const dimProps = { style: { color: "#909399" } };\n\nexport default function')], None, None, [(TP3, A, "展开了属性")]),
    ("N32", DETAIL, W_P_DANGER, "<style dangerouslySetInnerHTML={{ __html: '.b-tag{color:#909399}' }} />" + W_P_DANGER, [(TP4, A, "不是直接写在标签的 className 上")]),  # 对照：字面量写到标签
    ("N31", DETAIL, W_P_DANGER, '<span className="b-tag b-tag--danger sm:md:hover:!text-[#67c23a]">重验签未通过（存档与签名不符）</span>', [(TP3, A, "带 ! 的文字颜色")]),  # 对照：四层前缀再加 !
    #    误报候选
    ("F01", DETAIL, W_P_DANGER, '<span className="b-tag b-tag--danger" data-testid="b-tag">重验签未通过（存档与签名不符）</span>', 等价),  # 别的属性里写着标签的类名，不是类名
    ("F02", SUBMIT, H_SPAN, '<span className="text-xs">' + H_TEXT + '</span><i className="text-[color:unset]" />', 等价),  # 等于继承
    ("F03", wrap_tags('<div className="*:text-inherit">', "</div>"), None, None, 等价),  # 等于继承
    ("N43a", wrap_tags("<DimWrap>", "</DimWrap>") + [(SUBMIT, H_DRAFT_FN, 'function DimWrap({ children }: { children: React.ReactNode }) {\n  return <div className="[&_*]:text-[var(--fg-3)]">{children}</div>;\n}\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N43b", wrap_tags("<DimWrap>", "</DimWrap>") + [(SUBMIT, H_DRAFT_FN, 'function DimWrap({ children }: { children: React.ReactNode }) {\n  return <div className="*:text-[var(--fg-3)]!">{children}</div>;\n}\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N30d", wrap_tags('<div className="[&_*]:text-[var(--fg-3)]">', "</div>"), None, None, [(TH6, A, "不带自己的文字颜色")]),  # 对照
    ("N62", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".draft-alert { color: var(--fg-3); }\n"), (SUBMIT, 'className="mb-5"\n                  title={`检测到本地草稿', 'className="mb-5 draft-alert"\n                  title={`检测到本地草稿')], None, None, [(TH6, A, "手写类")]),  # 对照：调用处带手写类
    # ── V：第五轮（9 条的用例）自己再配的：评审者第二轮指出漏网以后新加、改过的检查，各配正反例 ──
    #    样式表：嵌套规则后面写声明、再嵌套规则再写声明；嵌套规则前面少写分号（Chrome 实测：整条规则被丢掉，标签就没有文字颜色了）
    ("V01", BIDS, W_BASE_TAIL, "  border: 1px solid transparent; white-space: nowrap;\n  color: var(--foreground);\n  &.is-compact { padding: 0 4px }\n  color: #909399;\n  &.is-wide { margin: 0 }\n}\n", [(TS1, A, "#909399")]),
    ("V02", BIDS, W_BASE_TAIL, "  border: 1px solid transparent; white-space: nowrap;\n  color: var(--foreground)\n  &.is-compact { padding: 0 4px }\n}\n", [(TS1, A, "一条也没有")]),
    #    样式表：of 后面那一段套在 :not()、:is()、:where() 里的也管得到标签（Chrome 实测）；套在 :has() 里的管的是外面的元素
    ("V03", BIDS, C_DANGER, C_DANGER + "span:nth-last-child(1 of .b-tag) { color: #909399; }\n", [(TS1, A, "#909399")]),
    ("V04", BIDS, C_DANGER, C_DANGER + "span:not(:nth-child(1 of .b-tag)) { color: #909399; }\n", [(TS1, A, "#909399")]),
    ("V04b", BIDS, C_DANGER, C_DANGER + "span:where(:nth-child(1 of .b-tag)) { color: #909399; }\n", [(TS1, A, "#909399")]),
    ("V04c", BIDS, C_DANGER, C_DANGER + "span:is(:nth-child(2n of .b-tag)) { color: #909399; }\n", [(TS1, A, "#909399")]),
    ("V04d", BIDS, C_DANGER, C_DANGER + "span:not(:is(:nth-last-child(2n of .b-tag))) { color: #909399; }\n", [(TS1, A, "#909399")]),
    ("V06", BIDS, C_DANGER, C_DANGER + "span:has(:nth-child(1 of .b-tag)) { color: #909399; }\n", [(TH6, A, "只许对着短标题和图标")]),  # 标签那边照常管它；提示条这边按「不带上下文、只按标签选」拦（第十轮起）：条件成不成立算不出
    ("V06b", BIDS, C_DANGER, C_DANGER + "span:is(:has(:nth-child(1 of .b-tag))) { color: #909399; }\n", [(TH6, A, "只许对着短标题和图标")]),  # 同 V06
    ("V06c", BIDS, C_DANGER, C_DANGER + "span:not(:has(:nth-child(1 of .b-tag))) { color: #909399; }\n", [(TH6, A, "只许对着短标题和图标")]),  # 同 V06
    ("V07", BIDS, C_DANGER, C_DANGER + "span:nth-of-type(1) { color: #909399; }\n", [(TH6, A, "只许对着短标题和图标")]),  # 标签那边仍然压不过；提示条这边小字会被选中，第十轮起拦
    #    第 2 条：三个色调改成同一种
    ("V08", [(BIDS, C_INFO, ".b-tag--info    { background: #f4f4f5; border-color: #e9e9eb; }\n"), (BIDS, C_WARN, ".b-tag--warning { background: #f4f4f5; border-color: #e9e9eb; }\n"), (BIDS, C_SUCC, ".b-tag--success { background: #f4f4f5; border-color: #e9e9eb; }\n")], None, None, [(TS2, A, "两两不同")]),
    #    页面：标签上带手写类但那个类自己不设文字颜色；标签上展开属性；别的属性里写着标签的类名；页面里自带样式表
    ("V10", [(BIDS, C_DANGER, C_DANGER + ".cc-note { margin: 0; }\n"), (DETAIL, W_P_DANGER, '<span className="b-tag b-tag--danger cc-note">重验签未通过（存档与签名不符）</span>')], None, None, 等价),
    ("V11", MYBIDS, V_MYBIDS_OPEN, V_MYBIDS_OPEN[:-2] + " {...rest}>", [(TP3, A, "展开了属性")]),
    ("V12", DETAIL, W_P_DANGER, '<span className="b-tag b-tag--danger" title="b-tag">重验签未通过（存档与签名不符）</span>', 等价),
    ("V12b", DETAIL, W_P_DANGER, W_P_DANGER + '<i data-testid="b-tag" />', 等价),  # 别的属性里写着标签的类名、元素自己没有 className：不是标签
    ("V12c", DETAIL, W_P_DANGER, '<span className="b-tag b-tag--danger" data-scope=".b-tag > span">重验签未通过（存档与签名不符）</span>', 等价),  # 别的属性里写着带标签类名的选择器：不是类名
    ("V13", DETAIL, W_P_DANGER, "<style>{`.b-tag{color:#909399}`}</style>" + W_P_DANGER, [(TP4, A, "不是直接写在标签的 className 上")]),
    ("V14", "src/components/tag-style-sheet.tsx", None, "export const S = () => <style>{`.b-tag{color:#909399}`}</style>;\n", [(TP5, A, "对不上")]),
    #    提交页：提示条根节点上带的手写类定义在别的样式表里；本文件组件的别的写法（React.memo(function)、转两道）；
    #    包着的组件根节点再包一层；**: 前缀加 !；React.createElement
    ("V15", [(GLOBALS, APPEND, "\n.draft-alert { color: var(--fg-3); }\n"), (SUBMIT, V_USAGE_CN, V_USAGE_CN.replace('className="mb-5"', 'className="mb-5 draft-alert"'))], None, None, [(TH6, A, "手写类")]),
    ("V16", [(SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'const DraftHint = React.memo(function DraftHint() {\n  return <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n});\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("V17", [(SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'function DraftHintCore() {\n  return <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n}\nconst DraftHint2 = DraftHintCore;\nconst DraftHint = DraftHint2;\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("V18", [(SUBMIT, W_REACT_IMPORT, 'import { memo, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'const DraftHint = memo(() => <span className="text-xs">' + H_TEXT + "</span>);\n\n" + H_DRAFT_FN)], None, None, 等价),
    ("V19", wrap_tags("<DimWrap>", "</DimWrap>") + [(SUBMIT, H_DRAFT_FN, 'function DimWrap({ children }: { children: React.ReactNode }) {\n  return <InnerWrap>{children}</InnerWrap>;\n}\nfunction InnerWrap({ children }: { children: React.ReactNode }) {\n  return <div className="*:text-[var(--fg-3)]">{children}</div>;\n}\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("V20", wrap_tags("<DimWrap>", "</DimWrap>") + [(SUBMIT, H_DRAFT_FN, 'function DimWrap({ children }: { children: React.ReactNode }) {\n  return <div className="text-[var(--fg-3)]">{children}</div>;\n}\n\n' + H_DRAFT_FN)], None, None, 等价),  # 不带 ! 的压不过提示条根节点自己的文字色
    ("V21", wrap_tags('<div className="**:text-[var(--fg-3)]!">', "</div>"), None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("V22", SUBMIT, H_SPAN, '{React.createElement("span", { className: "text-xs text-[var(--fg-3)]" }, "' + H_TEXT + '")}', [(TH6, A, "认不出")]),
    ("V23", SUBMIT, H_SPAN, '<span className="text-xs text-[color:unset]!">' + H_TEXT + "</span>", 等价),  # 等于继承
    # ── T：第二位评审者续审（第三、四批，对着第五、六轮之间的几版）手写的 22 个，原样搬过来、逐条登记处置 ──
    #    （他的 P01–P04 四个误报候选在这里记作 Q01–Q04：P 组是页面上标签的类名）
    #    样式表：字符串外的转义引号（样式表里是个标识符、不是字符串的开头）；属性名和冒号之间紧贴着注释
    ("N02f", BIDS, C_DANGER, C_DANGER + '.x-dummy { content: \\"\n.b-tag { color: #909399 }\n.x-dummy2 { content: " }\n.x-dummy3 { content: " }\n.x-dummy4 { content: " }\n', [(TS1, A, "样式表的字符串不能跨行")]),  # 按口径应当报「读不了」：真实 CSS 里没收口的字符串吞到文件末尾
    ("N02g", BIDS, C_DANGER, C_DANGER + '.x-dummy { content: \\"\n.b-tag { color: #909399 }\n.x-dummy2 { content: "a" "b"; }\n', [(TS1, A, "配不上对")]),  # 真实 CSS：.x-dummy 没收口，后面两条成了嵌套在它里面的规则——按口径报「读不了」
    ("M01", BIDS, C_DANGER, C_DANGER + ".b-tag--danger { color/* 说明 */: #f56c6c; }\n", [(TS1, A, "紧贴着字母")]),  # 按口径应当报「读不了」
    ("Q01", BIDS, C_DANGER, C_DANGER + '.x-dummy::before { content: "/* 提示 */"; }\n', 等价),  # 字符串里的斜杠星号和注释结尾在同一个字符串里，吃不掉规则
    ("Q02", BIDS, C_DANGER, C_DANGER + '.x-dummy::before { content: "a {/* b */} c"; }\n', 等价),  # 字符串里写着 JSX 注释的样子
    ("Q03", BIDS, C_DANGER, C_DANGER + '.x-dummy::before { content: "{"; }\n.x-dummy::after { content: "}"; }\n', 等价),  # 字符串里的花括号
    ("Q04", BIDS, C_DANGER, C_DANGER + ".x-dummy::before { content: \"it's\"; }\n", 等价),  # 双引号字符串里的单引号
    #    样式表：嵌套规则、条件块后面直接写的声明
    ("N57e", BIDS, W_BASE_TAIL, "  border: 1px solid transparent; white-space: nowrap;\n  color: var(--foreground);\n  @media (min-width: 1px) { &.x { padding: 0 } }\n  color: #909399;\n}\n", [(TS1, A, "#909399")]),
    ("N57f", BIDS, W_BASE_TAIL, "  border: 1px solid transparent; white-space: nowrap;\n  color: var(--foreground);\n  &.x { &.y { padding: 0 } color: #909399 }\n}\n", [(TS1, A, "#909399")]),
    #    页面：把 className 写成 class（评审者记作 R45b，与 R45 同形）
    ("R45b", DETAIL, P_SIGNED, '<span class="b-tag b-tag--success">已电子签名</span>', [(TP4, A, "不是直接写在标签的 className 上")]),
    #    页面：自带样式的另一种写法——<link> 的地址里放着一段样式
    ("N32b", DETAIL, P_SIGNED, '<link rel="stylesheet" href="data:text/css,.b-tag{color:#909399}" />' + P_SIGNED, [(TP4, A, "不是直接写在标签的 className 上")]),
    ("N32d", [("src/components/__probe-style.tsx", None, 'export const TagDimStyle = () => <style dangerouslySetInnerHTML={{ __html: ".b-tag{color:#909399}" }} />;\n'), (TEST, LIST_END, "  'components/__probe-style.tsx',\n" + LIST_END)], None, None, [(TP4, A, "不是直接写在标签的 className 上")]),  # 新文件里写的，照第 5 条的提示加进了清单
    ("F06", "src/components/__probe-testid.tsx", None, 'export const Probe = () => <i data-testid="b-tag" />;\n', 等价),  # 新文件里只有一个 data-testid="b-tag" 的 <i />（没用到标签）
    #    提交页：本文件组件的别的写法
    ("N29d", [(SUBMIT, W_REACT_IMPORT, 'import { forwardRef, memo, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'const DraftHint = memo(\n  forwardRef<HTMLSpanElement>((_props, ref) => <span ref={ref} className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>),\n);\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # memo(forwardRef(…))
    ("N29h", [(SUBMIT, W_REACT_IMPORT, 'import { memo, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'function DraftHintInner() {\n  return <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n}\nconst DraftHint = memo(DraftHintInner);\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # memo(DraftHintInner)——括号里是另一个函数的名字
    ("N29e", [(SUBMIT, H_SPAN, "<DraftHint />"), (SUBMIT, H_DRAFT_FN, 'class DraftHint extends React.Component {\n  render() {\n    return <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n  }\n}\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # 类组件
    #    提交页：小字不是 JSX 写法——模块级常量、组件函数直接当子表达式、调本文件的一个函数
    ("N36", [(SUBMIT, H_SPAN, "{RECOVERY_HINT}"), (SUBMIT, H_DRAFT_FN, 'const RECOVERY_HINT = <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N36b", [(SUBMIT, H_SPAN, "{DraftHint}"), (SUBMIT, H_DRAFT_FN, 'function DraftHint() {\n  return <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n}\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N36c", [(SUBMIT, H_SPAN, "{renderHint()}"), (SUBMIT, H_DRAFT_FN, 'const renderHint = () => (<span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>);\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    ("N63", [(SUBMIT, H_SPAN, '<span className={HINT_CLASS}>' + H_TEXT + "</span>"), (SUBMIT, H_DRAFT_FN, 'const HINT_CLASS = "text-xs text-[var(--fg-3)]";\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "认不出")]),  # 对照：类名在变量里
    #    提交页：外面那层是本文件组件——根节点没有类名，包着 children 的里层带颜色
    ("N43c", wrap_tags("<DimWrap>", "</DimWrap>") + [(SUBMIT, H_DRAFT_FN, 'function DimWrap({ children }: { children: React.ReactNode }) {\n  return <div className="rounded-xl"><div className="*:text-[var(--fg-3)]">{children}</div></div>;\n}\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),
    #    误报候选
    ("F02b", SUBMIT, H_SPAN, '<span className="text-xs">' + H_TEXT + '</span><i className="text-[color:revert-layer]" />', 等价),  # 撤销这一层，等于没写
    # ── U：第八轮自己补的。评审者那两个转义引号的样本（N02f、N02g）本身花括号就不配对，报「读不了」是对的；
    #    换成配对的写法，才看得出「字符串外的反斜杠转义下一个字」那两行各管什么
    ("N02h", BIDS, C_DANGER, C_DANGER + '.x-dummy { content: \\" }\n.b-tag { color: #909399 }\n.x-dummy2 { content: "a" "b"; }\n', [(TS1, A, "#909399")]),  # 真实 CSS：.x-dummy 在第一行就收口，.b-tag 那条是顶层规则
    ("N02i", BIDS, C_DANGER, C_DANGER + '.x-dummy { content: \\" }\n.b-tag { padding: 0 }\n.x-dummy2 { content: "a" "b"; }\n', 等价),  # 对照：转义引号后面是一条无关的声明
    ("M01b", BIDS, C_DANGER, C_DANGER + '.x-dummy { content: \\" }\n.y { padding: 0/*说明*/; }\n', [(TS1, A, "紧贴着字母")]),  # 按口径应当报「读不了」：转义引号后面留着的注释记号也要认得出
    # ── U（续）：第九轮自己补的——提交页里小字的另外几种写法：花括号里隔着 ||、包在空片（<>…</>）里、展开属性里、
    #    放进别的属性里（title）、条件表达式里选一个。前六个真实渲染出来都是提示条里一行浅色小字
    ("U01", [(SUBMIT, H_SPAN, "{recoveryHint || " + H_SPAN + "}"), (SUBMIT, H_DRAFT_FN, 'const recoveryHint = <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # 隔着 ||
    ("U02", [(SUBMIT, H_SPAN, "<>{recoveryHint}</>"), (SUBMIT, H_DRAFT_FN, 'const recoveryHint = <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # 包在空片里
    ("U03", [(SUBMIT, H_ALERT_CN, "title={HINT_TITLE}"), (SUBMIT, H_DRAFT_FN, 'const HINT_TITLE = <span className="text-[var(--fg-3)]">' + H_TEXT + "</span>;\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # 放进 title 属性里的元素常量
    ("U04", [(SUBMIT, H_ALERT_CN, "title={renderHintTitle()}"), (SUBMIT, H_DRAFT_FN, 'function renderHintTitle() {\n  return <span className="text-[var(--fg-3)]">' + H_TEXT + "</span>;\n}\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # 放进 title 属性里的本文件函数
    ("U05", [(SUBMIT, H_SPAN, "{...renderHints()}"), (SUBMIT, H_DRAFT_FN, 'function renderHints() {\n  return [<span className="text-xs text-[var(--fg-3)]" key="hint">' + H_TEXT + "</span>];\n}\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "认不出")]),  # 展开属性里调本文件的函数
    ("U05b", SUBMIT, H_SPAN, "{...renderHintsExternal()}", [(TH6, A, "认不出")]),  # 展开属性里调别的函数：认不出
    ("U06", [(SUBMIT, H_SPAN, "{DraftHint}"), (SUBMIT, H_DRAFT_FN, 'const DraftHint = showHint ? <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span> : null;\n\n" + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # 条件表达式里选一个
    ("U06b", [(SUBMIT, H_SPAN, "{DraftHint}"), (SUBMIT, H_DRAFT_FN, 'const HINT_ON = <span className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>;\n" + 'const DraftHint = showHint ? HINT_ON : null;\n\n' + H_DRAFT_FN)], None, None, [(TH6, A, "不带自己的文字颜色")]),  # 两边写的是别的常量的名字
    # 对照（不该报）
    ("U09", SUBMIT, H_DISCARD, '<SpButton variant="xs" onClick={discardRecovery} aria-label={formatLabel(1)}>丢弃</SpButton>', 等价),  # 别的属性里调一个不是本文件定义的函数：多半返回文字，不报
    ("U10", SUBMIT, H_SPAN, H_SPAN + "{String(1)}", 等价),  # 会渲染出元素的位置上调返回文字的内置函数
    ("U11", [(SUBMIT, H_SPAN, ""), (SUBMIT, H_ALERT_CN, 'title={`检测到本地草稿${recoveryTs ? "（" + dayjs(recoveryTs).format("HH:mm") + "）" : ""}，是否恢复？' + H_TEXT + '`}')], None, None, 等价),  # 对照：那句小字并进标题的文字里（标题是深色的，不带着自己的颜色）
    # ── B：第二位评审者第五批（对着 3b3831601 的用例）手写的 96 个，原样搬过来、逐条登记处置。他的编号 Q01–Q101 照原号记在这里
    #    （B10 就是他的 Q10）。三类处置：
    #    ① 上一版误报的——这一版起不报，记作等价：Q01–Q03、Q06（花括号里调返回文字的函数）、Q60、Q61（地址的文件名里有 b-tag）、
    #       Q86、Q87（外层组件里和提示条并排的元素）、Q93（花括号里 .map(…)）；
    #    ② 上一版漏网的——这一版起挂，原因见各行；
    #    ③ 口径外，记作等价并写明：Q15、Q16、Q22、Q50（从别的文件引入的组件、函数、常量读不到）、Q62（object 里的样式表不作用到页面上）。
    #    Q52（提示条里面带色调色的图标）、Q95（类名经函数拼）是按设计拦下 ──
    #    花括号里调返回文字的函数（上一版报认不出，是误报）
    ("B01", [(SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {recoveryTs ? dayjs(recoveryTs).format("HH:mm") : "--"}，仅含报价等文字信息</span>')], None, None, 等价),  # 方法调用，返回文字
    ("B02", [(SUBMIT, H_SPAN, '<span className="text-xs">草稿里的报价 {formatBidPrice(123456)}，仅含报价等文字信息</span>')], None, None, 等价),  # 别处导入的格式化函数
    ("B03", [(SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {new Date(recoveryTs ?? 0).toLocaleTimeString("zh-CN")}，仅含报价等文字信息</span>')], None, None, 等价),
    ("B04", [(SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {String(recoveryTs)}，仅含报价等文字信息</span>')], None, None, 等价),  # 对照：内置函数
    ("B05", [(SUBMIT, H_SPAN, '<span className="text-xs">{`草稿保存于 ${recoveryTs ? dayjs(recoveryTs).format("HH:mm") : "--"}，仅含报价等文字信息`}</span>')], None, None, 等价),  # 对照：放进模板串的
    ("B06", [top('function savedAtNode(ts: number | null) {\n  return <span className="tabular-nums">{ts ? dayjs(ts).format("HH:mm") : "--"}</span>;\n}'), (SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {savedAtNode(recoveryTs)}，仅含报价等文字信息</span>')], None, None, 等价),  # 本文件的函数，返回不带颜色的小字，里面有一处方法调用
    #    引用的东西没跟过去（上一版漏网）
    ("B07", [react("useMemo"), inner("  const recoveryHint = useMemo(() => " + B_GRAY + ", []);"), (SUBMIT, H_SPAN, "{recoveryHint}")], None, None, K_COL),  # 对照（上一版就挂）：useMemo 的常量
    ("B08", [inner("  const savedAtText = (ts: number | null) => dayjs(ts).format(\"HH:mm\");"), (SUBMIT, H_SPAN, '<span className="text-xs">草稿保存于 {savedAtText(recoveryTs)}，仅含报价等文字信息</span>')], None, None, 等价),  # 对照：返回文字的箭头函数
    ("B10", [top("const RECOVERY_NOTES = {\n  short: " + B_GRAY + ",\n};"), (SUBMIT, H_SPAN, "{RECOVERY_NOTES.short}")], None, None, K_COL),  # 对象的一个属性
    ("B11", [top("const RECOVERY_NOTES = {\n  short: " + B_GRAY + ",\n};"), (SUBMIT, H_SPAN, '{RECOVERY_NOTES["short"]}')], None, None, K_COL),  # 下标写法
    ("B12", [(SUBMIT, H_SPAN, "{recoveryHint}"), inner("  let recoveryHint: React.ReactNode;\n  if (recoveryTs) recoveryHint = " + B_GRAY + ";\n  else recoveryHint = " + B_PLAIN + ";")], None, None, K_COL),  # let，在 if 的两支里各赋一次
    ("B13", [top("const RECOVERY_HINT = " + B_GRAY + " as const;"), (SUBMIT, H_SPAN, "{RECOVERY_HINT}")], None, None, K_COL),  # 常量后面带 as const
    ("B14", [top('const RECOVERY_HINT = (typeof window === "undefined" ? ' + B_GRAY + " : null) as React.ReactNode;"), (SUBMIT, H_SPAN, "{RECOVERY_HINT}")], None, None, K_COL),  # 三元外面套 as
    ("B15", [new_file("src/components/draft-recovery-hint.tsx", "/** 草稿恢复提示条里的小字 */\nexport function DraftRecoveryHint() {\n  return " + B_GRAY + ";\n}\n"), (SUBMIT, B_HERO, B_HERO + '\nimport { DraftRecoveryHint } from "@/components/draft-recovery-hint";'), (SUBMIT, H_SPAN, "<DraftRecoveryHint />")], None, None, 等价),  # 口径外：另一个文件里的组件
    ("B16", [new_file("src/components/draft-recovery-note.tsx", "export const RECOVERY_HINT = " + B_GRAY + ";\n"), (SUBMIT, B_HERO, B_HERO + '\nimport { RECOVERY_HINT } from "@/components/draft-recovery-note";'), (SUBMIT, H_SPAN, "{RECOVERY_HINT}")], None, None, 等价),  # 口径外：另一个文件里的常量
    ("B17", [top("const hintProps = { children: " + B_GRAY + " };"), (SUBMIT, H_WRAP, H_WRAP.replace('gap-3">', 'gap-3" {...hintProps}>')), (SUBMIT, H_SPAN, "")], None, None, K_UNK),  # 属性展开：认不出
    ("B18", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{RECOVERY_HINT satisfies React.ReactNode}")], None, None, K_COL),  # 引用后面带 satisfies
    ("B19", [top("const renderHint = () => " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{renderHint?.()}")], None, None, K_COL),  # 对照（上一版就挂）：可选链调用
    #    别的属性里
    ("B20", [top("function recoveryTitle() {\n  return " + B_TITLE_GRAY + ";\n}"), (SUBMIT, B_TITLE, " " * 18 + "title={recoveryTitle()}\n")], None, None, K_COL),  # 对照（上一版就挂）
    ("B21", [top("const hintFactory = {\n  make: () => " + B_TITLE_GRAY + ",\n};"), (SUBMIT, B_TITLE, " " * 18 + "title={hintFactory.make()}\n")], None, None, K_COL),  # 本文件对象上的方法
    ("B22", [new_file("src/components/draft-recovery-title.tsx", "export function draftRecoveryTitle() {\n  return " + B_TITLE_GRAY + ";\n}\n"), (SUBMIT, B_HERO, B_HERO + '\nimport { draftRecoveryTitle } from "@/components/draft-recovery-title";'), (SUBMIT, B_TITLE, " " * 18 + "title={draftRecoveryTitle()}\n")], None, None, 等价),  # 口径外：另一个文件里的函数
    ("B23", [top("function TitleNode() {\n  return " + B_TITLE_GRAY + ";\n}"), (SUBMIT, B_TITLE, " " * 18 + "title={TitleNode}\n")], None, None, K_COL),  # 第十一轮起进去查（第三位评审者口径 14）：属性里写着本文件的函数的名字，它渲染出来的东西在提示条里
    ("B23b", [react("Component"), top("class TitleNode extends Component {\n  render() {\n    return " + B_TITLE_GRAY + ";\n  }\n}"), (SUBMIT, B_TITLE, " " * 18 + "title={TitleNode}\n")], None, None, K_COL),  # 同上（类组件，查它的 render）
    ("B24", [top('function HintSlot({ render }: { render: React.ReactNode }) {\n  return <div className="text-xs">{render}</div>;\n}\nconst GRAY_NOTE = <span className="text-[var(--fg-3)]">' + H_TEXT + "</span>;"), (SUBMIT, H_SPAN, "<HintSlot render={GRAY_NOTE} />")], None, None, K_COL),  # 对照（上一版就挂）：render 属性
    ("B25", [top('function HintSlot({ note }: { note: React.ReactNode }) {\n  return <div className="text-xs">{note}</div>;\n}\nconst GRAY_NOTE = <span className="text-[var(--fg-3)]">' + H_TEXT + "</span>;"), (SUBMIT, H_SPAN, "<HintSlot note={GRAY_NOTE} />")], None, None, K_COL),  # 对照（上一版就挂）
    ("B26", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{RECOVERY_HINT as React.ReactNode}")], None, None, K_COL),  # 对照（上一版就挂）
    ("B27", [(SUBMIT, H_SPAN, "{recoveryTs !== null && " + B_GRAY + "}")], None, None, K_COL),  # 对照（上一版就挂）
    ("B28", [(SUBMIT, H_SPAN, "<>" + B_GRAY + "</>")], None, None, K_COL),  # 对照（上一版就挂）
    ("B29", [(SUBMIT, H_SPAN, "{(() => " + B_GRAY + ")()}")], None, None, K_COL),  # 对照：立刻执行的箭头函数（上一版报认不出，这一版进去查到那个元素）
    ("B30", [top("const HintA = HintB;\nconst HintB = HintC;\nfunction HintC() {\n  return " + B_GRAY + ";\n}"), (SUBMIT, H_SPAN, "<HintA />")], None, None, K_COL),  # 对照（上一版就挂）：转了三道
    ("B31", [top('const DraftHint = React.memo(React.forwardRef<HTMLSpanElement>((_props, ref) => <span ref={ref} className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>));"), (SUBMIT, H_SPAN, "<DraftHint />")], None, None, K_COL),  # 对照（上一版就挂）
    ("B32", [top('const HintRow = () => <HintLeaf />;\nfunction HintLeaf() {\n  return typeof window === "undefined" ? <HintRow /> : ' + B_GRAY + ";\n}"), (SUBMIT, H_SPAN, "<HintRow />")], None, None, K_COL),  # 对照（上一版就挂）：成环
    ("B33", [top("const CycleA = CycleB;\nconst CycleB = CycleA;\nconst SelfCycle = SelfCycle;")], None, None, 等价),  # 对照：名字成环、都没用到
    ("B34", [top('const NodeA = typeof window === "undefined" ? NodeB : null;\nconst NodeB = typeof window === "undefined" ? <NodeC /> : null;\nfunction NodeC() {\n  return <NodeA />;\n}')], None, None, 等价),  # 对照：放着元素的常量成环
    ("B35", [react("useCallback"), inner("  const renderHint = useCallback(() => " + B_GRAY + ", []);"), (SUBMIT, H_SPAN, "{renderHint()}")], None, None, K_COL),  # 对照（上一版就挂）
    ("B36", [top("const RECOVERY_HINT = undefined ?? " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{RECOVERY_HINT}")], None, None, K_COL),  # 对照（上一版就挂）
    ("B37", [(SUBMIT, H_DISCARD, '<SpButton variant="xs" onClick={() => discardRecovery()}>丢弃</SpButton>')], None, None, 等价),  # 对照：onClick 换成箭头函数包一层
    ("B38", [top("const hintFactory = {\n  make: () => " + B_GRAY + ",\n};"), (SUBMIT, H_SPAN, "{hintFactory.make()}")], None, None, K_COL),  # 花括号里调本文件对象上的方法（上一版报认不出，这一版进去查到那个元素）
    ("B39", [top('function makeHint() {\n  return ' + B_GRAY + ';\n}\nconst RECOVERY_HINT = typeof window === "undefined" ? makeHint() : null;'), (SUBMIT, H_SPAN, "{RECOVERY_HINT}")], None, None, K_COL),  # 常量是调函数得来的
    ("B39b", [top("function makeHint() {\n  return " + B_GRAY + ";\n}\nconst RECOVERY_HINT = makeHint();"), (SUBMIT, H_SPAN, "{RECOVERY_HINT}")], None, None, K_COL),
    ("B39c", [B_JSX_IMPORT, top('const RECOVERY_HINT = jsx("span", { className: "text-xs text-[var(--fg-3)]", children: "' + H_TEXT + '" });'), (SUBMIT, H_SPAN, "{RECOVERY_HINT}")], None, None, K_UNK),  # 常量是 jsx() 造出来的：认不出
    ("B39d", [inner("  const [hintNode] = useState<React.ReactNode>(" + B_GRAY + ");"), (SUBMIT, H_SPAN, "{hintNode}")], None, None, K_COL),  # 放在 state 里
    #    外面那几层
    ("B40", wrap_tags("<DimWrap>", "</DimWrap>") + [react("cloneElement"), top('function DimWrap({ children }: { children: React.ReactElement }) {\n  return cloneElement(children, { className: "**:text-[var(--fg-3)]" });\n}')], None, None, K_UNK),  # cloneElement 改 children：认不出
    ("B41", wrap_tags("<DimWrap>", "</DimWrap>") + [react("Component"), top('class DimWrap extends Component<{ children: React.ReactNode }> {\n  render() {\n    return <div className="**:text-[var(--fg-3)]">{this.props.children}</div>;\n  }\n}')], None, None, K_COL),  # 对照（上一版就挂）：类组件
    ("B42", wrap_tags('<DimWrap boxClassName="[&_span]:text-[var(--fg-3)]">', "</DimWrap>") + [top('function DimWrap({ boxClassName, children }: { boxClassName?: string; children: React.ReactNode }) {\n  return <div className={boxClassName}>{children}</div>;\n}')], None, None, K_UNK),  # 对照（上一版就挂，报认不出）：类名经属性传进去
    ("B43", wrap_tags('<div style={{ color: "var(--fg-3)" }}>', "</div>"), None, None, 等价),  # 对照：外层内联的文字颜色压不进去
    ("B44", wrap_tags('<div style={{ "--foreground": "var(--fg-3)" } as React.CSSProperties}>', "</div>"), None, None, K_COL),  # 外层内联样式改 --foreground
    ("B45", wrap_tags('<div className="recovery-dim">', "</div>") + [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".recovery-dim * { color: var(--fg-3); }\n")], None, None, K_COL),  # 外层类名：样式表里给它的子孙设颜色
    ("B46", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".b-alert--readable .text-xs { color: var(--fg-3); }\n")], None, None, K_HAND),  # 对照（上一版就挂）
    ("B47", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".b-alert-body span:not(.b-alert-title) { color: var(--fg-3); }\n")], None, None, K_RULE),  # 对着提示条里面的元素、最后一段里没有类名
    ("B48", wrap_tags("<OuterBox><InnerBox>", "</InnerBox></OuterBox>") + [top('function OuterBox({ children }: { children: React.ReactNode }) {\n  return <section className="rounded-xl">{children}</section>;\n}\nfunction InnerBox({ children }: { children: React.ReactNode }) {\n  return <div className="[&_.text-xs]:text-[var(--fg-3)]">{children}</div>;\n}')], None, None, K_COL),  # 对照（上一版就挂）
    ("B49", wrap_tags("<DimWrap dim>", "</DimWrap>") + [top('function DimWrap({ dim, children }: { dim?: boolean; children: React.ReactNode }) {\n  return <div className={dim ? "**:text-[var(--fg-3)]" : ""}>{children}</div>;\n}')], None, None, K_COL),  # 对照（上一版就挂）：类名按属性决定——三元列得出结果，这一版报的是带色（上一版报认不出）
    ("B50", wrap_tags("<DimWrap>", "</DimWrap>") + [new_file("src/components/dim-wrap.tsx", 'export function DimWrap({ children }: { children: React.ReactNode }) {\n  return <div className="**:text-[var(--fg-3)]">{children}</div>;\n}\n'), (SUBMIT, B_HERO, B_HERO + '\nimport { DimWrap } from "@/components/dim-wrap";')], None, None, 等价),  # 口径外：另一个文件里的组件
    #    别的把小字变淡的路子
    ("B51", [(SUBMIT, H_SPAN, '<span className="text-xs opacity-60">' + H_TEXT + "</span>")], None, None, K_DIM),  # 透明度
    ("B52", [(SUBMIT, H_SPAN, '<CircleCheck className="mr-1 inline h-3.5 w-3.5 text-[var(--success)]" />\n                    <span className="text-xs">' + H_TEXT + "</span>")], None, None, K_COL),  # 按设计拦下：提示条里面带色调色的图标（图标要带色调色的，像提示条自己的图标那样用登记过的手写类）
    ("B53", [(SUBMIT, H_SPAN, '<span className="text-xs"><font color="var(--fg-3)">' + H_TEXT + "</font></span>")], None, None, K_UNK),  # 标签的属性上写颜色
    ("B54", [(SUBMIT, H_SPAN, '<span className="text-xs [-webkit-text-fill-color:var(--fg-3)]">' + H_TEXT + "</span>")], None, None, K_COL),  # 对照（上一版就挂）
    ("B55", [(SUBMIT, H_SPAN, '<span className="text-xs text-(--fg-3)">' + H_TEXT + "</span>")], None, None, K_COL),  # 对照（上一版就挂）
    ("B58", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".muted-note { color: var(--fg-3); }\n"), (SUBMIT, H_SPAN, '<span className="text-xs muted-note">' + H_TEXT + "</span>")], None, None, K_HAND),  # 对照（上一版就挂）
    ("B59", [(SUBMIT, H_SPAN, '<span className="text-xs tabular-nums">' + H_TEXT + "</span>")], None, None, 等价),  # 对照：只多一个不改颜色的类
    #    哪几个属性里写到标签算数（第 4、5 条）
    ("B60", [new_file("src/components/help-link.tsx", 'export function HelpLink() {\n  return <a href="/help/b-tag.html">标签用法帮助</a>;\n}\n')], None, None, 等价),  # 上一版误报：地址的文件名里有 b-tag
    ("B61", [new_file("src/components/tag-icon.tsx", 'export function TagIcon() {\n  return <img src="/img/b-tag.png" alt="" />;\n}\n')], None, None, 等价),  # 上一版误报
    ("B62", [(DETAIL, W_P_DANGER, '<object data="data:text/css,.b-tag{color:#909399}" />' + W_P_DANGER)], None, None, 等价),  # 口径外：object 里的样式表不作用到页面上
    ("B63", [(DETAIL, W_P_DANGER, '<a href="data:text/css,.b-tag{color:#909399}">样式</a>' + W_P_DANGER)], None, None, [(TP4, A, "不是直接写在标签的 className 上")]),  # 对照（上一版就挂）：地址里放着一段样式
    ("B64", [new_file("src/components/tag-help.tsx", 'export function TagHelp() {\n  return <span title="b-tag 用法说明">帮助</span>;\n}\n')], None, None, 等价),  # 对照（上一版就过）
    #    切块那一段：字符串外的反斜杠、标识符里的转义
    ("B70", [(BIDS, C_DANGER, C_DANGER + ".b-tag { col\\or: #909399; }\n")], None, None, [(TS1, A, "#909399")]),  # 属性名里用转义（CSS 里等于 color）
    ("B71", [(BIDS, C_DANGER, C_DANGER + ".b-tag \\{ color: #909399 }\n")], None, None, [(TS1, A, "多一个右花括号")]),  # 对照（上一版就挂）：花括号配不上对
    ("B72", [(BIDS, C_DANGER, C_DANGER + ".x-dummy { padding: 0 } \\\n")], None, None, 等价),  # 对照（上一版就过）：文件末尾一个反斜杠
    ("B73", [(BIDS, C_DANGER, C_DANGER + ".x-dummy { font-family: Foo\\\n  Bar; }\n")], None, None, 等价),  # 对照（上一版就过）：值里用反斜杠接行
    #    属性里包在调用里面的、map 的回调里现写的
    ("B83", [new_file("src/lib/draft-title.ts", 'import type { ReactNode } from "react";\n\n/** 短标题外面再包一层（示例） */\nexport function wrapTitle(node: ReactNode): ReactNode {\n  return node;\n}\n'), (SUBMIT, B_HERO, B_HERO + '\nimport { wrapTitle } from "@/lib/draft-title";'), (SUBMIT, B_TITLE, " " * 18 + "title={wrapTitle(" + B_TITLE_GRAY + ")}\n")], None, None, K_COL),  # 属性里包在认不出的调用里面的现成元素
    ("B88", [new_file("src/lib/draft-title.ts", 'import type { ReactNode } from "react";\n\n/** 短标题外面再包一层（示例） */\nexport function wrapTitle(node: ReactNode): ReactNode {\n  return node;\n}\n'), (SUBMIT, B_HERO, B_HERO + '\nimport { wrapTitle } from "@/lib/draft-title";'), (SUBMIT, H_SPAN, "{wrapTitle(" + B_GRAY + ")}")], None, None, K_COL),  # 对照（上一版就挂，报认不出）
    ("B89", [top("const TITLE_NODES = {\n  main: " + B_TITLE_GRAY + ",\n};"), (SUBMIT, B_TITLE, " " * 18 + "title={TITLE_NODES.main}\n")], None, None, K_COL),  # 属性里取对象的一个属性
    ("B80", [(SUBMIT, H_SPAN, '{[1].map((n) => <span key={n} className="text-xs text-[var(--fg-3)]">' + H_TEXT + "</span>)}")], None, None, K_COL),  # 对照（上一版就挂，报认不出）
    ("B81", [top("function hintLines() {\n  return [" + B_GRAY.replace("<span ", '<span key="hint" ') + "];\n}"), (SUBMIT, H_SPAN, "{hintLines()}")], None, None, K_COL),  # 对照（上一版就挂）
    ("B82", [(SUBMIT, H_SPAN, "{({ node: " + B_GRAY + " }).node}")], None, None, K_COL),  # 对照（上一版就挂）
    ("B90", [(SUBMIT, H_SPAN, '<span {...{ className: "text-xs text-[var(--fg-3)]" }}>' + H_TEXT + "</span>")], None, None, K_UNK),  # 类名经属性展开
    ("B91", [(SUBMIT, H_SPAN, '<span className="text-xs" {...rest}>' + H_TEXT + "</span>")], None, None, K_UNK),  # 对照：另展开一个对象——认不出
    #    外面那层组件里和提示条并排的元素（上一版误报）
    ("B86", wrap_tags("<DimWrap>", "</DimWrap>") + [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return (\n    <section className="rounded-xl border p-4">\n      <span className="!text-[var(--danger)]">本地草稿</span>\n      {children}\n    </section>\n  );\n}')], None, None, 等价),  # 并排的标签，够不着提示条里面
    ("B87", wrap_tags("<DimWrap>", "</DimWrap>") + [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return (\n    <section className="rounded-xl border p-4">\n      <ul className="**:text-[var(--fg-3)]">\n        <li>恢复后文件要重新选择</li>\n      </ul>\n      {children}\n    </section>\n  );\n}')], None, None, 等价),  # 并排的列表
    ("B84", wrap_tags("<DimWrap>", "</DimWrap>") + [B_JSX_IMPORT, top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return jsx("div", { className: "**:text-[var(--fg-3)]", children });\n}')], None, None, K_UNK),  # 外层组件用 jsx() 造：认不出
    ("B85", wrap_tags('<div className="recovery-dim">', "</div>") + [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".recovery-dim { --foreground: var(--fg-3); }\n")], None, None, K_COL),  # 外层类名：样式表里改 --foreground
    ("B92", wrap_tags("<DimWrap>", "</DimWrap>") + [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return <span className="!text-[var(--danger)]">{children}</span>;\n}')], None, None, K_COL),  # 对照（上一版就挂）：带 ! 的包着 children
    #    定义里面引用放着元素的常量、map 列表、类名经函数拼
    ("B93", [top('const NOTES = ["草稿仅含报价等文字信息", "标书文件需重新选择"];'), (SUBMIT, H_SPAN, '{NOTES.map((n) => <span key={n} className="text-xs">{n}</span>)}')], None, None, 等价),  # 上一版误报：花括号里 .map(…)
    ("B94", [top('function t(key: string): string {\n  return key;\n}'), (SUBMIT, B_TITLE, ' ' * 18 + 'title={t("draft.recoverTitle")}\n')], None, None, 等价),  # 对照（上一版就过）：属性里调返回文字的本文件函数
    ("B95", [(SUBMIT, V_USAGE_CN, 'className={cn("mb-5")}\n                  title={`检测到本地草稿')], None, None, K_UNK),  # 按设计拦下：提示条的类名经函数拼
    ("B96", [top("const RECOVERY_HINT = " + B_GRAY + ";\nfunction DraftHint() {\n  return RECOVERY_HINT;\n}"), (SUBMIT, H_SPAN, "<DraftHint />")], None, None, K_COL),  # 本文件组件的 return 里放着元素的常量
    ("B96b", [top('function HintSlot({ render }: { render: () => React.ReactNode }) {\n  return <div className="text-xs">{render()}</div>;\n}\nconst GRAY_NOTE = <span className="text-[var(--fg-3)]">' + H_TEXT + "</span>;"), (SUBMIT, H_SPAN, "<HintSlot render={() => GRAY_NOTE} />")], None, None, K_COL),  # 对照（上一版挂，报认不出）
    ("B96c", [top("const NOTE = " + B_GRAY.replace("<span ", '<span key="note" ') + ";\nfunction DraftHint() {\n  return [1].map(() => NOTE);\n}"), (SUBMIT, H_SPAN, "<DraftHint />")], None, None, K_COL),  # 本文件组件里 map 从常量生成
    ("B97", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{[RECOVERY_HINT]}")], None, None, K_COL),  # 花括号里是数组
    ("B98", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{({ node: RECOVERY_HINT }).node}")], None, None, K_COL),  # 对象字面量取属性、属性值是常量
    ("B99", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{recoveryTs !== null && RECOVERY_HINT}")], None, None, K_COL),  # 对照（上一版就挂）
    ("B100", [(SUBMIT, V_USAGE_CN, 'className={showRecovery ? "mb-5" : ""}\n                  title={`检测到本地草稿')], None, None, 等价),  # 对照（上一版就过）：类名写成三元
    ("B101", [(SUBMIT, H_SPAN, "<DraftHint />"), top("function DraftHint() {\n  return <span className=\"text-xs\">" + H_TEXT + "</span>;\n}")], None, None, 等价),  # 对照（上一版就过）：本文件组件里不带颜色
    # ── B（续）：自己照着补的——同族的写法、新加检查的对照 ──
    #    样式表：给提示条里面的元素设颜色的规则
    ("B201", [(BIDS, C_DANGER, C_DANGER + ".b-t\\61 g { color: #909399; }\n")], None, None, [(TS1, A, "#909399")]),  # 类名里用转义（CSS 里就是 .b-tag）
    ("B202", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".b-alert-b\\6fdy span { color: var(--fg-3); }\n")], None, None, K_RULE),  # 前面那一段里用转义
    ("B203", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + "span { color: var(--fg-3); }\n")], None, None, K_RULE),  # 不带上下文、只按标签选
    ("B204", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + "div { color: var(--fg-3); }\n")], None, None, K_RULE),
    ("B205", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + "* { color: var(--fg-3); }\n")], None, None, K_RULE),
    ("B205b", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ":not(.b-alert-title) { color: var(--fg-3); }\n")], None, None, K_RULE),  # 不带标签的 :not(…)：谁都有份
    ("B205c", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ":where(span) { color: var(--fg-3); }\n")], None, None, K_RULE),  # :where(…) 里写着标签
    ("B206", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + "[data-x] { color: var(--fg-3); }\n")], None, None, 等价),  # 口径外：属性选择器（同标签那边，R07）
    ("B207", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".b-alert-body > * { color: var(--fg-3); }\n")], None, None, K_RULE),
    ("B208", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".b-alert { & span { color: var(--fg-3); } }\n")], None, None, K_RULE),  # 嵌套写法
    ("B209", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".b-alert>.text-xs { color: var(--fg-3); }\n")], None, None, K_HAND),  # 组合符前后不留空格：最后一段里写着小字的类名，先挂在「自带颜色的手写类」那一条上
    ("B210", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".b-alert-ico, .b-alert span.b-alert-title { color: #67c23a; }\n")], None, None, 等价),  # 对照：只对着图标、短标题
    ("B211", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + "main span { color: var(--fg-3); }\n")], None, None, 等价),  # 口径外：带着别的上下文（提示条在不在这个 main 里面，这里看不出来）
    ("B212", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".info-bar > span { color: var(--fg-3); }\n")], None, None, 等价),  # 口径外：同上
    ("B213", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + "button { color: var(--brand); }\n")], None, None, 等价),  # 口径外：组件渲染出来的是什么标签认不出
    ("B214", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + "p { color: var(--fg-3); }\n")], None, None, 等价),  # 对照：提示条里面没有 p
    ("B215", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + "span { color: inherit; }\n")], None, None, 等价),  # 对照：等于继承
    ("B216", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ".b-alert-body span { padding: 0; }\n")], None, None, 等价),  # 对照：不设文字颜色
    ("B217", [(BIDS, W_READABLE_TAIL, W_READABLE_TAIL + ":is(.b-alert).is-compact { color: var(--fg-3); }\n")], None, None, [(TA7, A, "排在最后的是可读修饰类那一条")]),  # 写在同一段里的是根节点自己：归下一条用例管（它排在最后，先挂在那一条断言上）
    ("B218", [(BIDS, A_READABLE, ".b-alert--readable { col\\or: var(--fg-3); }\n")], None, None, [(TA7, A, "值是常规文字色")]),  # 根节点规则里属性名用转义
    ("B219", [(BIDS, C_DANGER, C_DANGER + ".b-tag { col\\6fr: #909399; }\n")], None, None, [(TS1, A, "#909399")]),  # 十六进制的转义
    #    提交页：属性里的、取成员的另几种写法
    ("B221", [top("const TITLE_GRAY = " + B_TITLE_GRAY + ";"), (SUBMIT, B_TITLE, " " * 18 + "title={wrapTitle(TITLE_GRAY)}\n")], None, None, K_COL),  # 认不出的调用、参数里是常量
    ("B222", [top("const RECOVERY_NOTES = {\n  plain: " + B_PLAIN2 + ",\n  danger: " + B_GRAY + ",\n};"), (SUBMIT, H_SPAN, "{RECOVERY_NOTES.plain}")], None, None, 等价),  # 对照：取的是不带颜色的那一项
    ("B223", [top("const RECOVERY_NOTES = {\n  plain: " + B_PLAIN2 + ",\n  danger: " + B_GRAY + ",\n};"), (SUBMIT, H_SPAN, "{RECOVERY_NOTES[kind]}")], None, None, K_UNK),  # 第十二轮：下标取不到值的报认不出，不进整个对象（进去会把别的项也当成渲染出来的）
    ("B224", [top("function makeHint() {\n  return " + B_GRAY + ";\n}"), inner("  const [hintNode] = useState<React.ReactNode>(makeHint());"), (SUBMIT, H_SPAN, "{hintNode}")], None, None, K_COL),
    ("B225", [(SUBMIT, H_SPAN, "{recoveryHint}"), inner("  let recoveryHint: React.ReactNode = null;\n  recoveryHint ??= " + B_GRAY + ";")], None, None, K_COL),  # ??= 赋值
    ("B226", [top("const factory = {\n  make() {\n    return " + B_GRAY + ";\n  },\n};"), (SUBMIT, H_SPAN, "{factory.make()}")], None, None, K_COL),  # 对象上的方法写法
    ("B227", [top("const RECOVERY_NOTES = {\n  short: " + B_GRAY + ",\n};\nconst NOTES2 = RECOVERY_NOTES;"), (SUBMIT, H_SPAN, "{NOTES2.short}")], None, None, K_COL),  # 对象转了一道
    ("B228", [top("const RECOVERY_NOTES = {\n  short: " + B_GRAY + ",\n};\nfunction pick() {\n  return RECOVERY_NOTES.short;\n}"), (SUBMIT, H_SPAN, "{pick()}")], None, None, K_COL),  # 本文件函数的 return 里取成员
    ("B229", [top("const RECOVERY_NOTES = {\n  short: " + B_GRAY + ",\n};"), (SUBMIT, H_SPAN, "{recoveryTs ? RECOVERY_NOTES.short : null}")], None, None, K_COL),
    ("B230", [top("const RECOVERY_NOTES = {\n  plain: " + '<span className="text-xs">标题</span>' + ",\n  danger: " + B_TITLE_GRAY + ",\n};"), (SUBMIT, B_TITLE, " " * 18 + "title={RECOVERY_NOTES.plain}\n")], None, None, 等价),  # 对照：属性里取的是不带颜色的那一项
    ("B231", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{(() => RECOVERY_HINT)()}")], None, None, K_COL),  # 立刻执行的函数，返回的是常量
    ("B232", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{`共 ${RECOVERY_HINT} 条`}")], None, None, 等价),  # 对照：模板串里的不渲染成元素
    ("B233", [top("const BADGE = " + B_GRAY + ";"), (SUBMIT, H_SPAN, '{count === BADGE ? <span className="text-xs">一条</span> : null}')], None, None, 等价),  # 对照：比较的两边不算
    ("B234", [top("const BADGE = " + B_GRAY + ";"), (SUBMIT, H_SPAN, '{BADGE ? <span className="text-xs">一条</span> : null}')], None, None, 等价),  # 对照：条件不算
    ("B235", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_SPAN, "{items.map((RECOVERY_HINT) => <span className=\"text-xs\">{RECOVERY_HINT}</span>)}")], None, None, K_COL),  # 按设计拦下：定义只按名字对、不看作用域——回调的参数和模块级的常量重名时多报，确认后改个名
    ("B236", [react("cloneElement"), (SUBMIT, H_SPAN, "{cloneElement(<span className=\"text-xs\">{text}</span>)}")], None, None, K_UNK),  # 提示条里面用 cloneElement：认不出
    #    透明度的另几种写法、外层的
    ("B241", [(SUBMIT, H_SPAN, '<span className="text-xs opacity-[0.5]">' + H_TEXT + "</span>")], None, None, K_DIM),
    ("B242", [(SUBMIT, H_SPAN, '<span className="text-xs [opacity:0.5]">' + H_TEXT + "</span>")], None, None, K_DIM),
    ("B243", wrap_tags('<div className="opacity-60">', "</div>"), None, None, K_DIM),  # 外面一层带透明度
    #    外层组件包着 children 的另几种写法
    ("B245", wrap_tags("<DimWrap>", "</DimWrap>") + [top('function DimWrap(props: { children: React.ReactNode }) {\n  return <div className="*:text-[var(--fg-3)]">{props.children}</div>;\n}')], None, None, K_COL),  # props.children
    ("B246", wrap_tags("<DimWrap>", "</DimWrap>") + [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return <Inner body={children} />;\n}\nfunction Inner({ body }: { body: React.ReactNode }) {\n  return <div className="*:text-[var(--fg-3)]">{body}</div>;\n}')], None, None, K_COL),  # children 传给了本文件的另一个组件：分不清，全查
    ("B247", wrap_tags("<DimWrap>", "</DimWrap>") + [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return (\n    <section className="p-4">\n      {cond ? <span className="!text-[var(--danger)]">并排的</span> : null}\n      {children}\n    </section>\n  );\n}')], None, None, 等价),  # 对照：并排的（隔着三元）
    ("B248", wrap_tags("<DimWrap>", "</DimWrap>") + [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return (\n    <section className="p-4">\n      {cond ? <div className="*:text-[var(--fg-3)]">{children}</div> : <div>{children}</div>}\n    </section>\n  );\n}')], None, None, K_COL),  # 包着 children 的那层隔着三元
    #    地址里放着样式的另几种写法
    ("B251", [new_file("src/components/tag-stylesheet.tsx", "export function TagStylesheet() {\n  return <link rel=\"stylesheet\" href={`${base}/b-tag.css`} />;\n}\n")], None, None, 等价),  # 对照：样式表文件的文件名里有 b-tag
    ("B252", [new_file("src/components/help-link2.tsx", 'export function HelpLink2() {\n  return <a href={"/help/" + "b-tag" + ".html"}>标签用法帮助</a>;\n}\n')], None, None, 等价),  # 对照：加号连起来的地址
    ("B253", [(DETAIL, W_P_DANGER, '<a href={"data:text/css,.b-tag{color:#909399}"}>样式</a>' + W_P_DANGER)], None, None, [(TP4, A, "不是直接写在标签的 className 上")]),  # 花括号里写着一段样式
    #    第六批（评审者补的五个：m_r6）
    ("B91b", [top('const rest = { className: "text-[var(--fg-3)]" };'), (SUBMIT, H_SPAN, '<span className="text-xs" {...rest}>' + H_TEXT + "</span>")], None, None, K_UNK),  # 小字的类名后面另展开一个本文件的对象（合起来就是带色的小字）：认不出
    ("B102", [(SUBMIT, H_SPAN, "<DraftHint />"), top("function DraftHint({ dim }: { dim?: boolean }) {\n  return dim ? " + B_GRAY + " : " + B_PLAIN + ";\n}")], None, None, K_COL),  # 按设计拦下：本文件组件按属性决定带不带色，两支都查
    ("B103", [top("function RecoveryAlert({ hint }: { hint: React.ReactNode }) {\n  return (\n    <BAlert type=\"success\" className=\"mb-5\" title=\"检测到本地草稿，是否恢复？\">\n      {hint}\n    </BAlert>\n  );\n}"), (SUBMIT, B_BLOCK, "              {showRecovery && (\n                <RecoveryAlert hint={" + B_GRAY + "} />\n              )}\n")], None, None, K_LOST),  # 提示条整个挪进本文件的组件：调用处那一层不是提示条组件自己——找不到，停下来要人看
    ("B103b", [top("function RecoveryAlert({ hint, onAccept, onDiscard }: { hint: React.ReactNode; onAccept: () => void; onDiscard: () => void }) {\n  return (\n    <BAlert type=\"success\" className=\"mb-5\" title=\"检测到本地草稿，是否恢复？\">\n      <div className=\"flex flex-wrap items-center gap-3\">\n        <SpButton variant=\"xs\" onClick={onAccept}>恢复草稿</SpButton>\n        <SpButton variant=\"xs\" onClick={onDiscard}>丢弃</SpButton>\n        {hint}\n      </div>\n    </BAlert>\n  );\n}"), (SUBMIT, B_BLOCK, "              {showRecovery && (\n                <RecoveryAlert hint={" + B_GRAY + "} onAccept={acceptRecovery} onDiscard={discardRecovery} />\n              )}\n")], None, None, K_LOST),  # 同上，按钮那一行也留在组件里、只把小字经属性传进去
    ("B104", [top('const wrapProps = { className: "**:text-[var(--fg-3)]" };')] + wrap_tags("<div {...wrapProps}>", "</div>"), None, None, K_UNK),  # 外面那层的类名经属性展开、对象是本文件的常量：认不出
    #    取值的另几种流法（给「弄瞎用例一行 + 改坏源码一处」的双变异体配的样本）
    ("B237", [top("const RECOVERY_HINT = " + B_GRAY + ";\nconst WRAP = { RECOVERY_HINT };"), (SUBMIT, H_SPAN, "{WRAP.RECOVERY_HINT}")], None, None, K_COL),  # 对象里简写的一项
    ("B238", [top("const RECOVERY_HINT = " + B_GRAY + ";\nconst WRAP = { hint: RECOVERY_HINT };"), (SUBMIT, H_SPAN, "{WRAP.hint}")], None, None, K_COL),  # 对象的属性值是别的常量
    ("B239", [top("const RECOVERY_NOTE = " + B_GRAY + ";\nconst RECOVERY_HINT = RECOVERY_NOTE as const;"), (SUBMIT, H_SPAN, "{RECOVERY_HINT}")], None, None, K_COL),  # 转了一道、带 as const
    ("B239b", [top("const GRAY_LIST = [" + B_GRAY + "];\nconst MANY = [...GRAY_LIST];"), (SUBMIT, H_SPAN, "{MANY}")], None, None, K_COL),  # 数组展开
    ("B239c", [top("const RECOVERY_PROPS = { hint: " + B_GRAY + " };\nconst WRAP = { ...RECOVERY_PROPS };"), (SUBMIT, H_SPAN, "{WRAP.hint}")], None, None, K_COL),  # 对象展开
    ("B240", [(SUBMIT, H_SPAN, "{recoveryHint}"), top("const RECOVERY_NOTE = " + B_GRAY + ";"), inner("  let recoveryHint: React.ReactNode = null;\n  recoveryHint = RECOVERY_NOTE;\n")], None, None, K_COL),  # 赋值的右边是别的常量
    ("B244", [top("const RECOVERY_HINT = " + B_GRAY + ";"), (SUBMIT, H_DISCARD, '<SpButton variant="xs" onClick={() => toast(RECOVERY_HINT)}>丢弃</SpButton>')], None, None, 等价),  # 对照：事件处理函数的参数——不渲染在提示条里
    ("B249", [(SUBMIT, H_ROOT_OPEN, root_tail("opacity-60"))], None, None, K_DIM),  # 提示条根节点的类名里拼进去透明度
    ("B246b", wrap_tags("<DimWrap>", "</DimWrap>") + [top('function DimWrap({ children }: { children: React.ReactNode }) {\n  return <Inner body={<div className="p-1">{children}</div>} />;\n}\nfunction Inner({ body }: { body: React.ReactNode }) {\n  return <section className="*:text-[var(--fg-3)]">{body}</section>;\n}')], None, None, K_COL),  # 包着 children 的那层放在属性里传给本文件的另一个组件、那个组件又包了一层：分不清，全查
    ("B254", [new_file("src/components/tag-inline-style.tsx", 'export function TagInlineStyle() {\n  return <link rel="stylesheet" href="data:text/css,.b-tag{color:#909399}" />;\n}\n')], None, None, [(TP5, A, "清单与全门户写到标签的文件对不上")]),  # 清单外的文件里，地址上放着一段样式
    # ── E：第三位评审者（对着第四版 4f1d1cdda 的用例做增量评审）手写的 24 个，原样搬过来、逐条登记处置。他的编号照原号记在注释里
    #    （E04b 是 F3 把按钮的类换成不带颜色的那个，用来单看「事件处理里 document.createElement」这一句）。处置：
    #    必改 1（M1b、M1c）、必改 2（M5）、建议 6（M6）、7（M2）、8（M3）——上一版漏网，这一版起挂；
    #    必改 3（F3、F3b）、必改 4（B7）、必改 5（F1）、建议 9（F5）、10（F8）、11（C1）——上一版误报，这一版起不报
    #    （F3 评审者写的那一个还剩一句：按钮的 neu-btn-xs 是自带文字颜色的手写类，按设计拦下，E04b 是换了类的对照）；
    #    口径 12（M7，标签型上下文的选择器够得着）——仍不报，写进口径；口径 13（F7，里面的内联样式一刀切）——仍拦，写进口径；
    #    口径 14（属性里引用的本文件的函数不跟）——这一版起跟（B23、B23b 两个对照跟着改）；
    #    X1–X4、O1（各种写法不崩）——等价；O2、S1、S2（他先立住的对照）——挂 ──
    ("E01", [(SUBMIT, H_ROOT_OPEN, H_ROOT_OPEN.replace('""}`', '""}${type === "success" ? " opacity-60" : ""}`'))], None, None, K_DIM),  # M1b：根节点模板串里再拼一段三元
    ("E02", [top("function extraRootClasses(t: string): string {\n  return t === \"success\" ? \"opacity-60\" : \"\";\n}"), (SUBMIT, H_ROOT_OPEN, H_ROOT_OPEN.replace('""}`', '""} ${extraRootClasses(type)}`'))], None, None, K_DIM),  # M1c：根节点模板串里拼本文件函数的返回值
    ("E03", [(BIDS, E_READABLE, ".b-alert--readable { color: var(--foreground); opacity: 0.55; }\n")], None, None, K_DIMRULE),  # M5：根节点的样式规则里写透明度
    ("E04", [(SUBMIT, E_ACCEPT, E_ACCEPT + '\n                    <button type="button" className="neu-btn-xs" onClick={() => {\n                      const a = document.createElement("a");\n                      a.download = "draft-backup.json";\n                    }}>备份</button>')], None, None, K_HAND),  # F3：认不出那一句没有了；剩下的这句是按设计拦下（按钮自带文字颜色的手写类）
    ("E04b", [(SUBMIT, E_ACCEPT, E_ACCEPT + '\n                    <button type="button" className="backup-btn" onClick={() => {\n                      const a = document.createElement("a");\n                      a.download = "draft-backup.json";\n                    }}>备份</button>')], None, None, 等价),  # F3 换成不带颜色的类：事件处理里的 document.createElement 不报
    ("E05", [(SUBMIT, E_INNER, 'function RecoveryPanel({ children }: { children?: any }) {\n  const exportCsv = () => {\n    const a = document.createElement("a");\n    a.download = "panel.csv";\n  };\n  return <div className="recovery-panel">{children}<button type="button" className="neu-btn-xs" onClick={exportCsv}>导出</button></div>;\n}\n\n' + E_INNER)] + wrap_tags("<RecoveryPanel>", "</RecoveryPanel>"), None, None, 等价),  # F3b：包着提示条的本文件组件里，事件处理函数中的 document.createElement
    ("E06", [(SUBMIT, E_STATE, E_TIP_STATE), (SUBMIT, H_DISCARD, H_DISCARD + "\n                    <SpButton variant=\"xs\" onClick={() => setRestoredTip(" + E_DIM_EM + ")}>标记</SpButton>")], None, None, 等价),  # B7：onClick 里写给别处渲染的元素
    ("E07", [top(E_COPY + "const { note } = RECOVERY_COPY;"), (SUBMIT, H_SPAN, '<span className="text-xs">{note}</span>')], None, None, 等价),  # F1：解构把同对象里别处用的带色节点拖进来
    ("E07b", [top(E_COPY), (SUBMIT, H_SPAN, '<span className="text-xs">{RECOVERY_COPY.note}</span>')], None, None, 等价),  # F1ctl：同一对象、小字写 {RECOVERY_COPY.note}
    ("E08", [(SUBMIT, H_SPAN, '<span className="b-alert-ico">' + H_SPAN + "</span>")], None, None, K_KEEP),  # M6：小字包进带 b-alert-ico 的容器
    ("E09", [(SUBMIT, E_INNER, 'function RecoveryWrap({ children }: { children?: any }) {\n  return (\n    <div className="opacity-60">\n      {["draft"].map((it) => (\n        <section key={it}>{children}</section>\n      ))}\n    </div>\n  );\n}\n\n' + E_INNER)] + wrap_tags("<RecoveryWrap>", "</RecoveryWrap>"), None, None, K_DIM),  # M2：包着提示条的组件里 children 经 map 回调渲染
    ("E10", [(SUBMIT, H_SPAN, '<svg width="260" height="16"><text fill="#67c23a" fontSize="12">' + H_TEXT + "</text></svg>")], None, None, K_COL),  # M3：小字换成 SVG 的 text、fill 写浅色
    wrap_mid("E11", "opacity-100", 等价),  # F5：外面一层 opacity-100
    ("E12", [(SUBMIT, E_INNER, 'function ToneDot({ color }: { color?: string }) { return <i data-tone={color} />; }\n\n' + E_INNER), (SUBMIT, E_ACCEPT, '<ToneDot color="#67c23a" />\n                    ' + E_ACCEPT)], None, None, 等价),  # F8：组件的属性叫 color
    ("E13", [(SUBMIT, H_SPAN, '<span className={"text-xs" + ""}>' + H_TEXT + "</span>")], None, None, 等价),  # C1：类名是两个字面量用加号拼的
    ("E14", wrap_tags("<section>", "</section>") + [(BIDS, E_READABLE, E_READABLE + "\nsection span { color: #67c23a; }\n")], None, None, 等价),  # M7（口径 12）：外面一层 section，样式表里 section span { color }
    ("E15", [(SUBMIT, H_SPAN, '<span className="text-xs" style={{ marginTop: 4 }}>' + H_TEXT + "</span>")], None, None, K_INLINE),  # F7（口径 13）：小字上写了不改颜色的内联样式
    ("E16", [(SUBMIT, H_SPAN, "{(() => " + B_PLAIN + ")()}")], None, None, 等价),  # X1：立刻执行的函数
    ("E17", [(SUBMIT, H_SPAN, '{["甲", "乙"].map((it) => (' + B_PLAIN2 + "))}")], None, None, 等价),  # X2：map
    ("E18", [(SUBMIT, H_SPAN, "{(recoveryHint?.() ?? " + B_PLAIN + ")}")], None, None, 等价),  # X3：可选链加空值合并
    ("E19", [top('function HintA() {\n  return <span className="text-xs">{HintB()}</span>;\n}\nfunction HintB() {\n  return showHint ? HintA() : null;\n}'), (SUBMIT, H_SPAN, "{HintA()}")], None, None, 等价),  # X4：本文件函数互调成环、提示条里调用
    ("E20", [(SUBMIT, H_SHOW, '              {showRecovery && (\n                <Suspense fallback={null}>\n                <BAlert\n'), (SUBMIT, H_END, "                </BAlert>\n                </Suspense>\n              )}\n              {sccaReason")], None, None, 等价),  # O1：Suspense 包住提示条
    ("E21", [top("function draftTitle() {\n  return " + B_TITLE_GRAY + ";\n}"), (SUBMIT, B_TITLE, " " * 18 + "title={draftTitle()}\n")], None, None, K_COL),  # O2：title={draftTitle()}
    ("E22", [(SUBMIT, H_SPAN, '<span className="text-xs text-foreground/60">' + H_TEXT + "</span>")], None, None, K_COL),  # S1：小字加 text-foreground/60（对照）
    ("E23", [(BIDS, E_READABLE, E_READABLE + ".b-alert-body .text-xs { color: #67c23a; }\n")], None, None, K_HAND),  # S2：样式表里 .b-alert-body .text-xs{color}（对照）
    # ── E2：第三位评审者续审（对着第五版草稿 v5e）的 14 个样本，照续审报告原样搬过来、逐条登记处置（他的原号记在注释里）。处置：
    #    必改 1（M1，+= 拼上淡色类）、必改 2（M2，根节点上属性展开）、建议 3（H1，on 开头的渲染属性）、建议 4（D2，fill 写在样式表的类里）——
    #    第五版漏网，这一版起挂；建议 5（D1，drop-shadow）——第五版误报，这一版起不报；建议 6（E2）——红了，报话改成「全查」；
    #    建议 7（K1，数字下标）、建议 8-乙（N3，枚举成员）——第五版报认不出（误报），这一版起取得到值；
    #    对照（N1b）、建议 8（N2）——报认不出，方向安全；建议 9（M6b，空片包字）——第五版漏网，这一版起挂；对照（H2）——全过 ──
    ("E24", [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += " opacity-60";\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, K_DIM + [(TH6, A, "opacity-60")]),  # 必须1（M1）根节点类名经复合赋值 += 拼上 opacity-60（评审者：漏网，静默全过）

    ("E25", [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls = rootCls + " opacity-60";\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, K_UNK),  # 对照（N1b）同样的改动写成 = rootCls + …（评审者：红，认不出）

    ("E26", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst ROOT_STYLE = { style: { opacity: 0.6 } };'),
        (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`} {...ROOT_STYLE}>'),
    ], None, None, K_UNK + [(TH6, A, "提示条根节点上展开了属性")]),  # 必须2（M2）根节点上属性展开注入 style（评审者：漏网，静默全过）

    ("E27", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox({ onEmpty }: { onEmpty?: () => any }) {\n  return <div className="note-box">{onEmpty ? onEmpty() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # 建议3（H1）本文件组件的属性叫 onEmpty、定义里在渲染位调用（评审者：漏网，全过）

    ("E28", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # 建议4（D2）SVG 的 text，fill 写在样式表的类里（评审者：漏网，全过）

    ("E29", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: drop-shadow(0 1px 1px rgba(15, 42, 81, 0.08)); }')], None, None, 等价),  # 建议5（D1）.b-alert--readable 里 filter: drop-shadow(…)（评审者：误报，红了）

    ("E30", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: blur(0); }')], None, None, 等价),  # 对照（D1b）filter: blur(0)（评审者：零效果的应当过）

    ("E31", [
        (SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return (\n    <>\n      <aside className="opacity-60">旧版提示</aside>\n      {["draft"].map((it) => (\n        <section key={it}>{children}</section>\n      ))}\n    </>\n  );\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'),
        (SUBMIT, '                  </div>\n                </BAlert>\n              )}\n              {sccaReason', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}\n              {sccaReason'),
    ], None, None, K_DIM + [(TH6, A, "全查")]),  # 建议6（E2）外包组件里并排的淡色元素 + children 经 map 转一道（评审者：红了，但报话说「外面包着的一层」）

    ("E32", [
        (SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return (\n    <>\n      <aside className="opacity-60">旧版提示</aside>\n      <section>{children}</section>\n    </>\n  );\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'),
        (SUBMIT, '                  </div>\n                </BAlert>\n              )}\n              {sccaReason', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}\n              {sccaReason'),
    ], None, None, 等价),  # 对照（E1）外包组件里并排的淡色元素 + children 直接渲染（评审者：全过）

    ("E33", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span>第一步</span>, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[0]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, 等价),  # 建议7（K1）数组字面量按数字下标取一项 {DRAFT_STEPS[0]}（评审者：报认不出，误报）

    ("E34", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert ${["b-alert--" + type, "b-alert--readable"].join(" ")}`}>')], None, None, K_UNK),  # 建议8（N2）根节点类名经数组 join 得来（评审者：报认不出，方向安全）

    ("E35", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nenum AlertTone { Success = "success", Error = "error" }'),
        (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${AlertTone.Success} b-alert--readable${className ? " " + className : ""}`}>'),
    ], None, None, 等价),  # 建议8-乙（N3）根节点类名里拼本文件枚举的成员（评审者：报认不出）

    ("E36", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-alert-ico"><><span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span></></span>')], None, None, K_KEEP),  # 建议9（M6b）b-alert-ico 里经空片包字（评审者：漏网，全过）

    ("E37", [(SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <SpButton variant="xs" onClick={() => { const tip = React.createElement("em", { className: "text-foreground/60" }, "已丢弃"); void tip; }}>标记</SpButton>')], None, None, 等价),  # 对照（H2）点击处理里 React.createElement 造淡色节点（评审者：全过）


    # ── L：自己照第六版的新规矩补的。前 19 个是续审那批的对照（和 E2 同一份清单 round2/repro-c3.json：评审者的样本旁边，每条规矩各配的「该过」
    #    或「该这么报」），后面 80 个（L20 起）是 round2/probe-l.json——根节点类名经 += 接上去的、枚举成员、根节点上展开属性、
    #    滤镜（样式表规则里、工具类里）、SVG 的字 fill/stroke 写在样式表的类里和继承、名字是 on 开头的渲染属性的各种写法、
    #    包着提示条的组件里的渲染属性（按名字找；整个交出去的、留着余下的分不清，当它读了）、数组按数字下标取一项、图标位置里经空片包字。
    #    「指望」：等价＝不该报；K_×＝应当挂、原因里要有那一句 ──
    ("L01", [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += " neu-btn-xs";\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, K_HAND + [(TH6, A, "neu-btn-xs")]),  # 必须1-乙（M1h）经 += 拼上自带文字颜色的手写类 neu-btn-xs（自己的：同一个洞）

    ("L02", [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += String(Date.now());\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, K_UNK),  # 必须1-丙（M1u）经 += 拼上取不到值的一段（自己的：应当报认不出）

    ("L03", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`} {...({})}>')], None, None, K_UNK + [(TH6, A, "提示条根节点上展开了属性")]),  # 必须2-乙（M2h）根节点上展开一个空对象（自己的：按口径也报认不出）

    ("L04", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox({ onClose }: { onClose?: () => any }) {\n  return <div className="note-box"><button type="button" onClick={onClose}>关</button></div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onClose={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, 等价),  # 对照（H1ctl）本文件组件的属性叫 onClose、定义里只交给按钮的 onClick（自己的：是事件处理，全过）

    ("L05", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox({ onEmpty }: { onEmpty?: () => any }) {\n  return <div className="note-box">{onEmpty ? onEmpty() : null}</div>;\n}\n\nfunction emptyNote() {\n  return <em className="text-foreground/60">暂无草稿</em>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={emptyNote} />'),
    ], None, None, K_COL),  # 建议3-乙（H1b）渲染属性里写的是本文件函数的名字（自己的：应当红）

    ("L06", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onEmpty?: () => any }) {\n  return <div className="note-box">{props.onEmpty ? props.onEmpty() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # 建议3-丙（H1c）组件参数没解构，定义里写 props.onEmpty()（自己的：应当红）

    ("L07", [(SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <SpButton variant="xs" onRender={() => <em className="text-foreground/60">暂无草稿</em>}>标记</SpButton>')], None, None, 等价),  # 对照（H1d）从别的文件引入的组件上名字是 on 开头的属性（自己的：读不到定义，当事件处理不查）

    ("L08", [
        (BIDS, APPEND, '\n.b-draft-note { fill: currentColor; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, 等价),  # 对照（D2ctl）样式表的类里写 fill: currentColor（自己的：跟着外面用的，全过）

    ("L09", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" className="b-draft-note"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # 建议4-乙（D2b）fill 写在外层 svg 的类上、字在里面（自己的：字跟着用，应当红）

    ("L10", [
        (BIDS, APPEND, '\n.b-draft-note { stroke: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # 建议4-丙（D2c）样式表的类里写 stroke（自己的：应当红）

    ("L11", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <svg width="15" height="15" viewBox="0 0 24 24" className="b-draft-note"><path d="M4 4h16v16H4z" /></svg>'),
    ], None, None, 等价),  # 对照（D2d）设 fill 的类挂在不画字的图标上（自己的：全过）

    ("L12", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: blur(2px); }')], None, None, K_DIMRULE + [(TH6, A, "blur(2px)")]),  # 建议5-乙（D1c）filter: blur(2px)（自己的：变糊，应当红）

    ("L13", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: brightness(0.8); }')], None, None, K_DIMRULE + [(TH6, A, "brightness(0.8)")]),  # 建议5-丙（D1d）filter: brightness(0.8)（自己的：变暗，应当红）

    ("L14", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: drop-shadow(0 1px 1px rgba(15, 42, 81, 0.08)) opacity(0.6); }')], None, None, K_DIMRULE + [(TH6, A, "opacity(0.6)")]),  # 建议5-丁（D1e）drop-shadow 和 opacity(0.6) 写在一起（自己的：应当红）

    ("L15", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span>第一步</span>, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[5]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, K_UNK),  # 对照（K1b）下标越界 {DRAFT_STEPS[5]}（自己的：应当报认不出）

    ("L16", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span>第一步</span>, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[Number(kind)]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, K_UNK),  # 对照（K1c）下标是变量 {DRAFT_STEPS[idx]}（自己的：应当报认不出）

    ("L17", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span className="text-foreground/60">第一步</span>, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[0]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, K_COL),  # 建议7-乙（K1d）取到的那一项自己带文字颜色（自己的：应当红，原因是文字颜色）

    ("L18", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nenum AlertExtra { Faint = "opacity-60" }'),
        (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} ${AlertExtra.Faint}`}>'),
    ], None, None, K_DIM + [(TH6, A, "opacity-60")]),  # 建议8-丙（N3b）拼进去的枚举成员的值是 opacity-60（自己的：枚举认得以后应当红，原因是透明度）

    ("L19", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-alert-ico"><><svg width="15" height="15" viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg></></span>')], None, None, 等价),  # 对照（M6bctl）b-alert-ico 里的空片只包着 svg 图标（自己的：全过）

    ("L20", [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += type === "success" ? " opacity-60" : "";\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, K_DIM + [(TH6, A, "opacity-60")]),  # L20 根节点类名经 += 接上一个三元（一支是透明度的类）

    ("L21", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst ROOT_EXTRA = " opacity-60";'),
        (SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += ROOT_EXTRA;\n  return (\n    <div className={`b-alert ${rootCls}`}>'),
    ], None, None, K_DIM + [(TH6, A, "opacity-60")]),  # L21 根节点类名经 += 接上本文件的常量（值是透明度的类）

    ("L22", [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += className ? " x1" : " y1";\n  rootCls += className ? " x2" : " y2";\n  rootCls += className ? " x3" : " y3";\n  rootCls += className ? " x4" : " y4";\n  rootCls += className ? " x5" : " y5";\n  rootCls += className ? " x6" : " y6";\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, K_UNK),  # L22 根节点类名经 6 句 += 各接一个三元：2×2 的 6 次方＝128 种，超过上限

    ("L23", [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += className ? " x1" : " y1";\n  rootCls += className ? " x2" : " y2";\n  rootCls += className ? " x3" : " y3";\n  rootCls += className ? " x4" : " y4";\n  rootCls += className ? " x5" : " y5";\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, 等价),  # L22b 根节点类名经 5 句 += 各接一个三元：正好 64 种，没超过上限

    ("L24", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nenum AlertNum { One = 1 }'),
        (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${AlertNum.One} b-alert--readable${className ? " " + className : ""}`}>'),
    ], None, None, K_UNK),  # L23 根节点类名里拼本文件枚举的成员，值是数字

    ("L25", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nenum AlertPlain { A }'),
        (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${AlertPlain.A} b-alert--readable${className ? " " + className : ""}`}>'),
    ], None, None, K_UNK),  # L24 根节点类名里拼本文件枚举里没写值的成员

    ("L26", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`} {...{ "data-testid": "draft-alert" }}>')], None, None, K_UNK + [(TH6, A, "提示条根节点上展开了属性")]),  # L25 根节点上展开的属性不改颜色（按口径也报认不出）

    ("L27", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: opacity(1); }')], None, None, 等价),  # L26 filter: opacity(1)

    ("L28", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: grayscale(0) sepia(0) invert(0); }')], None, None, 等价),  # L26 filter: grayscale(0) sepia(0) invert(0)

    ("L29", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: saturate(1) contrast(100%) brightness(1); }')], None, None, 等价),  # L26 filter: saturate(1) contrast(100%) brightness(1)

    ("L30", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: grayscale(1); }')], None, None, K_DIMRULE),  # L26 filter: grayscale(1)

    ("L31", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: grayscale(); }')], None, None, K_DIMRULE),  # L26 filter: grayscale() 不写参数（规范：全效）

    ("L32", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: invert(40%); }')], None, None, K_DIMRULE),  # L26 filter: invert(40%)

    ("L33", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: hue-rotate(0deg); }')], None, None, 等价),  # L26 filter: hue-rotate(0deg)

    ("L34", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: hue-rotate(90deg); }')], None, None, K_DIMRULE),  # L26 filter: hue-rotate(90deg)

    ("L35", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: contrast(0.92); }')], None, None, K_DIMRULE),  # L26 filter: contrast(0.92)

    ("L36", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: saturate(1.02); }')], None, None, K_DIMRULE),  # L26 filter: saturate(1.02)

    ("L37", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: brightness(1.2); }')], None, None, K_DIMRULE),  # L26 filter: brightness(1.2)

    ("L38", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: url(#soft); }')], None, None, K_DIMRULE),  # L26 filter: url(#soft)

    ("L39", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: var(--soft); }')], None, None, K_DIMRULE),  # L26 filter: var(--soft)

    ("L40", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: custom(0); }')], None, None, K_DIMRULE),  # L26 filter: 不认识的函数 custom(0)

    ("L41", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: blur(2px) drop-shadow(0 1px 1px rgba(0,0,0,.2)); }')], None, None, K_DIMRULE),  # L26 filter: blur(2px) drop-shadow(…)

    ("L42", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: Opacity(50%); }')], None, None, K_DIMRULE),  # L26 filter: Opacity(50%) 大小写

    ("L43", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: DROP-SHADOW(0 1px 1px #000); }')], None, None, 等价),  # L26 filter: DROP-SHADOW(…) 大小写

    ("L44", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: blur(); }')], None, None, 等价),  # L26 filter: blur() 不写参数（规范：0）

    ("L45", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: brightness(.8); }')], None, None, K_DIMRULE),  # L26 filter: brightness(.8)

    ("L46", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: blur(2rem); }')], None, None, K_DIMRULE),  # L26 filter: blur(2rem)（单位认不出）

    ("L47", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); filter: drop-shadow(0 1px 1px rgba(15, 42, 81, 0.08)) blur(0); }')], None, None, 等价),  # L26 filter: drop-shadow(…) blur(0)

    ("L48", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); -webkit-filter: blur(2px); }')], None, None, K_DIMRULE),  # L26 -webkit-filter: blur(2px)

    ("L49", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:blur(0)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # L27 工具类 [filter:blur(0)]

    ("L50", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:drop-shadow(0_1px_1px_rgb(15_42_81_/_0.08))]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # L27 工具类 [filter:drop-shadow(0_1px_1px_rgb(15_42_81_/_0.08))]（下划线是空格）

    ("L51", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs md:[filter:opacity(0.5)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # L27 工具类 md:[filter:opacity(0.5)] 带条件前缀

    ("L52", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:opacity(1)_blur(0)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # L27 工具类 [filter:opacity(1)_blur(0)]（下划线是空格）

    ("L53", [
        (BIDS, APPEND, '\n.b-draft-note { fill: none; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, 等价),  # L28 样式表的类里 fill: none

    ("L54", [
        (BIDS, APPEND, '\n.b-draft-note { fill: var(--fg-3); }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # L28 样式表的类里 fill: var(--fg-3)

    ("L55", [
        (BIDS, APPEND, '\n.b-draft-note { stroke: #67c23a !important; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # L28 样式表的类里 stroke 带 !important

    ("L56", [
        (BIDS, APPEND, '\n@media (min-width: 1px) {\n  .b-draft-note { fill: #67c23a; }\n}\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # L28 样式表的类里 写在条件块里的

    ("L57", [
        (BIDS, APPEND, '\n.b-draft-note:hover { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # L28 样式表的类里 :hover 状态下的

    ("L58", [
        (BIDS, APPEND, '\n.b-draft-note::before { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, 等价),  # L28 样式表的类里 伪元素上的

    ("L59", [
        (BIDS, APPEND, '\n.b-draft-note, .b-other { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-other" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # L28 样式表的选择器列表里的另一个类

    ("L60", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-other" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'),
    ], None, None, 等价),  # L28 字带的是别的类

    ("L61", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12"><tspan className="b-draft-note">草稿仅含报价等文字信息，标书文件需重新选择</tspan></text></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # L28 tspan 带这个类

    ("L62", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g className="b-draft-note"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>'),
    ], None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # L28 g 带这个类

    ("L63", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div className="b-draft-note"><svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg></div>'),
    ], None, None, K_COL),  # L29 外面一层 div 带着设了 fill 的类，字在里面

    ("L64", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note"><tspan fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</tspan></text></svg>'),
    ], None, None, K_COL),  # L29 text 带着设了 fill 的类，字在 tspan 里

    ("L65", [
        (BIDS, APPEND, '\n.b-draft-note { fill: #67c23a; }\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div className="b-other"><svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg></div>'),
    ], None, None, 等价),  # L29 对照：外面一层 div 带着别的类（样式表里没给它设 fill）

    ("L66", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox({ onEmpty: show }: { onEmpty?: () => any }) {\n  return <div className="note-box">{show ? show() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 参数换了名字 { onEmpty: show }

    ("L67", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onEmpty?: () => any }) {\n  const { onEmpty } = props;\n  return <div className="note-box">{onEmpty ? onEmpty() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 定义里从 props 上解构出来

    ("L68", [
        (SUBMIT, 'function BidSubmitInner() {', 'class NoteBox extends React.Component<{ onEmpty?: () => any }> {\n  render() {\n    return <div className="note-box">{this.props.onEmpty ? this.props.onEmpty() : null}</div>;\n  }\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 类组件里的 this.props.onEmpty

    ("L69", [
        (SUBMIT, 'function BidSubmitInner() {', 'class NoteBox extends React.Component<{ onEmpty?: () => any }> {\n  render() {\n    const { onEmpty } = this.props;\n    return <div className="note-box">{onEmpty ? onEmpty() : null}</div>;\n  }\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 类组件里从 this.props 上解构出来

    ("L70", [
        (SUBMIT, 'function BidSubmitInner() {', 'const NoteBox = memo(forwardRef<HTMLDivElement>(function NoteBox({ onEmpty }: { onEmpty?: () => any }, ref) {\n  return <div className="note-box" ref={ref}>{onEmpty ? onEmpty() : null}</div>;\n}));\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 定义包在 memo(forwardRef(…)) 里

    ("L71", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox({ onEmpty }: { onEmpty?: () => any }) {\n  return <div className="note-box">空</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, 等价),  # L29 对照：定义里没用到这个参数

    ("L72", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onClose?: () => any }) {\n  return <div className="note-box"><button type="button" onClick={props.onClose}>关</button></div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onClose={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, 等价),  # L29 对照：没解构的 props.onClose 只交给自己的 onClick

    ("L73", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox({ onToggle }: { onToggle?: () => any }) {\n  const fire = () => onToggle();\n  return <div className="note-box"><button type="button" onClick={fire}>切换</button></div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onToggle={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, 等价),  # L29 对照：参数在自己的事件处理用的函数里调用（const fire = () => onToggle(); onClick={fire}）

    ("L74", [
        (SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return (\n    <div className="recovery-wrap">\n      {children}\n      <NoteBox onEmpty={() => jsx("em", { className: "text-foreground/60" }, "已丢弃")} />\n    </div>\n  );\n}\n\nfunction NoteBox({ onEmpty }: { onEmpty?: () => any }) {\n  return <div className="note-box">{onEmpty ? onEmpty() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'),
        (SUBMIT, '                  </div>\n                </BAlert>\n              )}\n              {sccaReason', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}\n              {sccaReason'),
    ], None, None, K_UNK),  # L30 包着提示条的组件里，渲染属性里用 jsx() 造元素

    ("L75", [
        (SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return (\n    <div className="recovery-wrap">\n      {children}\n      <button type="button" className="backup-btn" onClick={() => { void jsx("em", { className: "text-foreground/60" }, "已丢弃"); }}>备份</button>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'),
        (SUBMIT, '                  </div>\n                </BAlert>\n              )}\n              {sccaReason', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}\n              {sccaReason'),
    ], None, None, 等价),  # L30 对照：包着提示条的组件里，点击处理里用 jsx() 造元素

    ("L76", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span className="text-foreground/60">第一步</span>, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[1]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, 等价),  # L31 下标 1 取到不带颜色的那一项

    ("L77", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span>第一步</span>, , <span>第三步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[1]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, K_UNK),  # L31 数组里这一项空着的

    ("L78", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_FIRST = <span>第一步</span>;\nconst DRAFT_STEPS = [...DRAFT_FIRST, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[0]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, K_UNK),  # L31 数组里这一项是展开出来的

    ("L79", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span>第一步</span>, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[-1]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, K_UNK),  # L31 下标是 -1

    ("L80", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span className="text-foreground/60">第一步</span>, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS["0"]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, K_COL),  # L31 下标写成字符串 ["0"]，取到带颜色的那一项

    ("L81", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span>第一步</span>, <span>第二步</span>];'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS["0"]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, 等价),  # L31 下标写成字符串 ["0"]，取到不带颜色的那一项

    ("L82", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = { 0: <span>第一步</span> };\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[0]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, 等价),  # L31 对象字面量里数字做键，按数字下标取

    ("L83", [
        (SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst DRAFT_STEPS = [<span><em className="text-foreground/60">第一步</em></span>, <span>第二步</span>];\n'),
        (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{DRAFT_STEPS[0]}：草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    ], None, None, K_COL),  # L31 取到的那一项里面嵌着一层带颜色的

    ("L84", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-alert-ico"><><><span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span></></></span>')], None, None, K_KEEP),  # L32 b-alert-ico 里套两层空片包字

    ("L85", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-alert-ico"><>{<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>}</></span>')], None, None, K_KEEP),  # L32 b-alert-ico 里的空片包着一个花括号

    ("L86", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onEmpty?: () => any }) {\n  const { onEmpty: show } = props;\n  return <div className="note-box">{show ? show() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 函数体里从 props 上解构出来换了名字

    ("L87", [
        (SUBMIT, 'function BidSubmitInner() {', 'class NoteBox extends React.Component<{ onEmpty?: () => any }> {\n  render() {\n    const { onEmpty: show } = this.props;\n    return <div className="note-box">{show ? show() : null}</div>;\n  }\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 类组件里从 this.props 上解构出来换了名字

    ("L88", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onEmpty?: () => any }) {\n  return <div className="note-box">{props["onEmpty"] ? props["onEmpty"]() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 下标是写着的字符串 props["onEmpty"]

    ("L89", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onEmpty?: () => any }) {\n  function body() {\n    return show ? show() : null;\n  }\n  const { onEmpty: show } = props;\n  return <div className="note-box">{body()}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 先用在函数声明的函数里、后面才解构出来换了名字

    ("L90", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onEmpty?: () => any; [key: string]: any }) {\n  let show: (() => any) | undefined;\n  ({ onEmpty: show } = props);\n  return <div className="note-box">{show ? show() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 赋值的解构里换了名字

    ("L91", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onEmpty?: () => any }) {\n  const { "onEmpty": show } = props;\n  return <div className="note-box">{show ? show() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 解构的属性名带着引号

    ("L92", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onEmpty?: () => any }) {\n  return <div className="note-box" {...props} />;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_UNK),  # L29 整个 props 交给别的组件（{...props}）

    ("L93", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { [key: string]: any }) {\n  return <div className="note-box">{Object.values(props).map((v: any, i: number) => (typeof v === "function" ? <span key={i}>{v()}</span> : null))}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 整个 props 交出去（Object.values(props) 里取出来调用）

    ("L94", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { [key: string]: any }) {\n  const key = "onEmpty";\n  return <div className="note-box">{props[key] ? props[key]() : null}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 下标不是写着的字符串 props[key]

    ("L95", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox({ title, ...rest }: { title?: string; [key: string]: any }) {\n  return <div className="note-box">{title}<Inner {...rest} /></div>;\n}\n\nfunction Inner({ onEmpty }: { onEmpty?: () => any }) {\n  return <span className="note-inner">{onEmpty ? onEmpty() : null}</span>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox title="提示" onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_UNK),  # L29 解构时留着余下的交下去（{ title, ...rest }）

    ("L96", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { title?: string; onEmpty?: () => any }) {\n  return <div className="note-box">{props["title"]}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, 等价),  # L29 对照：只取 props["title"]，没取这一个

    ("L97", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onClose?: () => any; [key: string]: any }) {\n  return <div className="note-box"><button type="button" onClick={() => { void Object.values(props); }}>关</button></div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onClose={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, 等价),  # L29 对照：props 整个交出去只在自己的点击处理里

    ("L98", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox(props: { onClose?: () => any }) {\n  return <div className="note-box"><button type="button" onClick={() => props["onClose"]?.()}>关</button></div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox onClose={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, 等价),  # L29 对照：下标是写着的字符串、只在自己的点击处理里 props["onClose"]

    ("L99", [
        (SUBMIT, 'function BidSubmitInner() {', 'function NoteBox({ title, ...rest }: { title?: string; [key: string]: any }) {\n  return <div className="note-box">{title}{Object.keys(rest).map((k) => (typeof rest[k] === "function" ? <span key={k}>{rest[k]()}</span> : null))}</div>;\n}\n\nfunction BidSubmitInner() {'),
        (SUBMIT, '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '<SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <NoteBox title="提示" onEmpty={() => <em className="text-foreground/60">暂无草稿</em>} />'),
    ], None, None, K_COL),  # L29 解构时留着余下的、按下标取出来调用（Object.keys(rest）、rest[k]）


    # ── G：第十一轮自己补的 94 个（对着第五版用例的新规矩，送审之前先自己挑一遍）。第三位评审者的 24 个在 E 组，这里是他没试到的同族写法：
    #    根节点类名拼法的取值与认不出、解构出来的元素、事件处理属性的各层写法与非 on 开头的渲染用属性、透明度与滤镜的工具类和样式表规则、
    #    SVG 画的字、图标位置包字、包着 children 的几层经函数或调用转一道、对象里按变量取一项、提示条组件的别的写法（memo、forwardRef、类组件）
    #    「指望」一栏：等价＝不该报（对照）；K_×＝应当挂、原因里要有那一句 ──
    ("G01", [(SUBMIT, '                <BAlert\n                  type="success"', '                <BAlert\n                  type={savedMore ? "success" : "info"}')], None, None, 等价),  # 根·调用处 type 是三元（取得到）
    ("G02", [(SUBMIT, '                <BAlert\n                  type="success"', '                <BAlert\n                  type={t}')], None, None, K_UNK),  # 根·调用处 type 是认不出的变量
    ("G03", [(SUBMIT, '                  className="mb-5"\n                  title={`检测到本地草稿', '                  className="mb-5 opacity-60"\n                  title={`检测到本地草稿')], None, None, K_DIM),  # 根·调用处 className 带透明度
    ("G04", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst COMPACT = false;'), (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}${COMPACT ? " opacity-60" : ""}`}>')], None, None, K_DIM),  # 根·拼进去本文件的常量（值认不出）
    ("G05", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst TONE_OPACITY = { success: "opacity-60", info: "" } as const;'), (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} ${TONE_OPACITY[type]}`}>')], None, None, K_DIM),  # 根·拼进去对象里按变量取的一项（认不出）
    ("G06", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst rootHelpers = { extra(t: string) { return t === "success" ? " opacity-60" : ""; } };'), (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} ${rootHelpers.extra(type)}`}>')], None, None, K_DIM),  # 根·拼进去本文件对象上的方法的返回值
    ("G07", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={cn("b-alert", `b-alert--${type}`, "b-alert--readable")}>')], None, None, K_LOST),  # 根·类名经别的文件的函数拼（认不出）
    ("G08", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`} style={{ opacity: 0.6 }}>')], None, None, K_INLINE),  # 根·内联样式写透明度
    ("G09", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} text-[var(--fg-3)]`}>')], None, None, 等价),  # 根·不带 ! 的文字颜色（压不过样式里那条，按口径不报）
    ("G10", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} *:text-[var(--fg-3)]`}>')], None, None, K_COL),  # 根·给里面的元素设颜色的工具类
    ("G11", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} [opacity:0.6]`}>')], None, None, K_DIM),  # 根·方括号写法设透明度
    ("G12", [(SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} opacity-100`}>')], None, None, 等价),  # 根·透明度 100
    ("G13", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst PAIR = [<em className="text-foreground/60">甲</em>, "乙"] as const;\nconst [first] = PAIR;'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{first}</span>')], None, None, K_COL),  # 解构·数组解构出来的是带色的元素
    ("G14", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst RECOVERY_COPY = { note: "草稿仅含报价等文字信息，标书文件需重新选择", tip: <em className="text-foreground/60">乙</em> };\nconst { note: text } = RECOVERY_COPY;'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{text}</span>')], None, None, 等价),  # 解构·换了名字，取到的是字符串
    ("G15", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst { note } = { note: <em className="text-foreground/60">甲</em> };'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{note}</span>')], None, None, K_COL),  # 解构·解构出来的是带色的元素
    ("G16", [(SUBMIT, 'const [showRecovery, setShowRecovery] = useState(false);', 'const [showRecovery, setShowRecovery] = useState(false);  const [restoredTip, setRestoredTip] = useState<any>(null);\n'), (SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>\n                    <SpButton variant="xs" onClick={() => setRestoredTip(<em className="text-foreground/60">已丢弃</em>)}>标记</SpButton>')], None, None, 等价),  # 事件·onClick 里现写的函数往别处放元素
    ("G17", [(SUBMIT, 'const [showRecovery, setShowRecovery] = useState(false);', 'const [showRecovery, setShowRecovery] = useState(false);  const [restoredTip, setRestoredTip] = useState<any>(null);\n'), (SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>\n                    <SpButton variant="xs" onClick={setRestoredTip(<em className="text-foreground/60">已丢弃</em>)}>标记</SpButton>')], None, None, 等价),  # 事件·onClick 里直接调
    ("G18", [(SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>\n                    <SpButton variant="xs" onClick={cond ? () => <em className="text-foreground/60">已丢弃</em> : undefined}>标记</SpButton>')], None, None, 等价),  # 事件·onClick 里三元里的一支是函数
    ("G19", [(SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>\n                    <SpButton variant="xs" onClick={useCallback(() => <em className="text-foreground/60">已丢弃</em>, [])}>标记</SpButton>')], None, None, 等价),  # 事件·onClick 里是 useCallback 包着的函数
    ("G20", [(SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" onClick={acceptRecovery} onKeyDown={() => <em className="text-foreground/60">已丢弃</em>}>恢复草稿</SpButton>')], None, None, 等价),  # 事件·onKeyDown 里现写的函数
    ("G21", [(SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" onClick={<em className="text-foreground/60">已丢弃</em>}>恢复草稿</SpButton>')], None, None, 等价),  # 事件·onClick 里直接写元素
    ("G22", [(SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>\n                    <button type="button" className="backup-btn" onClick={() => { const a = document.createElement("a"); a.download = "draft-backup.json"; }}>备份</button>')], None, None, 等价),  # 事件·onClick 里 document.createElement
    ("G23", [(SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" icon={() => <em className="text-foreground/60">已丢弃</em>} onClick={acceptRecovery}>恢复草稿</SpButton>')], None, None, K_COL),  # 属性·icon 里现写的函数（渲染在提示条里）
    ("G24", [(SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<SpButton variant="xs" only={() => <em className="text-foreground/60">已丢弃</em>} onClick={acceptRecovery}>恢复草稿</SpButton>')], None, None, K_COL),  # 属性·名字不是 on 开头（only）里现写的函数
    ("G25", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nfunction renderTitle() { return <em className="text-foreground/60">已丢弃</em>; }'), (SUBMIT, '                  title={`检测到本地草稿${recoveryTs ? "（" + dayjs(recoveryTs).format("HH:mm") + "）" : ""}，是否恢复？`}', '                  title={renderTitle}')], None, None, K_COL),  # 属性·title 里引用本文件的函数
    ("G26", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nfunction renderTitle() { return "标题"; }'), (SUBMIT, '                  title={`检测到本地草稿${recoveryTs ? "（" + dayjs(recoveryTs).format("HH:mm") + "）" : ""}，是否恢复？`}', '                  title={renderTitle}')], None, None, 等价),  # 属性·title 里引用本文件的函数（返回文字）
    ("G27", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="opacity-100">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, 等价),  # 外面一层·opacity-100
    ("G28", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="opacity-[1]">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, 等价),  # 外面一层·opacity-[1]
    ("G29", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="[opacity:100%]">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, 等价),  # 外面一层·[opacity:100%]
    ("G30", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="hover:opacity-100">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, 等价),  # 外面一层·带条件前缀的 opacity-100
    ("G31", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="opacity-[var(--x)]">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, K_DIM),  # 外面一层·值认不出的 opacity-[var(--x)]
    ("G32", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="opacity-[0.99]">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, K_DIM),  # 外面一层·opacity-[0.99]
    ("G33", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="opacity-60">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, K_DIM),  # 外面一层·opacity-60
    ("G34", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="!opacity-60">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, K_DIM),  # 外面一层·!opacity-60
    ("G35", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="md:opacity-60">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}')], None, None, K_DIM),  # 外面一层·md:opacity-60
    ("G36", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:opacity(0.5)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 里面·滤镜里的透明度
    ("G37", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:blur(2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 里面·模糊滤镜——第十三轮起按设计拦下（续审建议 5）
    ("G38", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-body { opacity: 0.6; }')], None, None, K_DIMRULE),  # 样式表·正文容器设透明度
    ("G39", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert--success { filter: blur(1px); }')], None, None, K_DIMRULE),  # 样式表·根节点（色调类）设滤镜
    ("G40", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-body span { opacity: .5; }')], None, None, K_DIMRULE),  # 样式表·提示条里面的 span 设透明度
    ("G41", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\nspan { opacity: .5; }')], None, None, K_DIMRULE),  # 样式表·不带上下文、只按标签选的 span 设透明度
    ("G42", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-ico { opacity: .5; }')], None, None, 等价),  # 样式表·图标设透明度（只淡图标）。第七版到第八版定稿误报过——记「里面的元素带着的类」时把图标的类也记了进去，定稿全量自查时挑出来，第八版定稿以后改掉
    ("G43", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert { opacity: 1; }')], None, None, 等价),  # 样式表·根节点透明度 1
    ("G44", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert--readable { opacity: 100%; }')], None, None, 等价),  # 样式表·根节点透明度 100%
    ("G45", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-body { transition: opacity .2s; }')], None, None, 等价),  # 样式表·正文容器只写了过渡
    ("G46", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-body .b-alert-ico { opacity: .5; }')], None, None, 等价),  # 样式表·图标设透明度（选择器前面写着提示条）。同 G42
    ("G47", [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n* { opacity: .9; }')], None, None, K_DIMRULE),  # 样式表·星号选择器设透明度
    ("G48", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="recovery-box">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}'), (BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.recovery-box * { opacity: .5; }')], None, None, K_DIMOUTER),  # 样式表·外面一层的类名，给它里面的都设透明度
    ("G49", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="wrap-x">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}'), (BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.wrap-x { opacity: .9; }')], None, None, K_DIMOUTER),  # 样式表·外面一层自己的类名设透明度
    ("G50", [(SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <div className="wrap-y">\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </div>\n              )}'), (BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.wrap-y { background: #f4f4f5; }')], None, None, 等价),  # 样式表·外面一层的类名只设了底色
    ("G51", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fill="currentColor" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # SVG·fill 是 currentColor
    ("G52", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fill="none" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # SVG·fill 是 none
    ("G53", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fill={tone} fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_UNK),  # SVG·fill 是变量（认不出）
    ("G54", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" fill="#67c23a"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # SVG·外面一层 svg 写 fill、里面画着字
    ("G55", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g stroke="#67c23a"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, K_COL),  # SVG·外面一层 g 写 stroke、里面画着字
    ("G56", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="fill-[#67c23a]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # SVG·fill- 工具类
    ("G57", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="fill-current" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # SVG·fill-current
    ("G58", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text style={{ fill: "#67c23a" }} fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_INLINE),  # SVG·内联样式写 fill
    ("G59", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><path d="M0 0h1v1z" fill="#67c23a" /></svg>')], None, None, 等价),  # SVG·路径设 fill（不是字）
    ("G60", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nfunction ToneDot({ color }: { color?: string }) { return <i data-tone={color} />; }'), (SUBMIT, '<SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>', '<ToneDot color="#67c23a" />\n                    <SpButton variant="xs" onClick={acceptRecovery}>恢复草稿</SpButton>')], None, None, 等价),  # 组件的属性叫 color
    ("G61", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs" color="#67c23a">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_UNK),  # 标签上写 color
    ("G62", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className={dense ? "b-alert-ico" : ""}><span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span></span>')], None, None, K_KEEP),  # 图标位置·类名写在三元里
    ("G63", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-alert-ico">{label}</span>')], None, None, K_KEEP),  # 图标位置·花括号里的字
    ("G64", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-alert-ico">{/* 注释 */}<Icon size={15} /></span>')], None, None, 等价),  # 图标位置·注释加自闭合的图标
    ("G65", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-alert-ico"><svg viewBox="0 0 1 1"><path d="M0 0h1v1z" /></svg></span>')], None, None, 等价),  # 图标位置·里面是 svg
    ("G66", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-alert-title">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 短标题的类（可读修饰类之下是常规色，不管）
    ("G67", [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className={"text-xs" + ""}>草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 类名用加号拼
    ("G68", [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return <div className="opacity-60">{["draft"].map((it) => <section key={it}>{children}</section>)}</div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, K_DIM),  # 外层组件·children 经 map 回调（不带括号）
    ("G69", [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return <div className="opacity-60">{(() => <section>{children}</section>)()}</div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, K_DIM),  # 外层组件·children 经立刻执行的函数
    ("G70", [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return <div className="wrap-a">{children}<button type="button" className="opacity-50">别处</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, 等价),  # 外层组件·包着 children 的只有一层，并排的按钮带透明度
    ("G71", [(SUBMIT, 'function BidSubmitInner() {', 'const RecoveryWrap = ({ children }: { children?: any }) => <div className="wrap-a">{children}</div>;\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, 等价),  # 外层组件·箭头函数写的，不带透明度
    ("G72", [(SUBMIT, 'function BidSubmitInner() {', 'const RecoveryWrap = ({ children }: { children?: any }) => <div className="wrap-a opacity-60">{children}</div>;\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, K_DIM),  # 外层组件·箭头函数写的，带透明度
    ("G73", [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  const body = <section>{children}</section>;\n  return <div className="wrap-a opacity-60">{body}</div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, K_DIM),  # 外层组件·children 放进变量再渲染
    ("G74", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst TONE_OPACITY = { success: "opacity-60", info: "" } as const;'), (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} ${TONE_OPACITY[type]}`}>')], None, None, K_DIM),  # 根·拼进去对象里按组件参数取的一项（取得到，带透明度）
    ("G75", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst TONE_PADDING = { success: "pl-2", info: "" } as const;'), (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} ${TONE_PADDING[type]}`}>')], None, None, 等价),  # 根·拼进去对象里按组件参数取的一项（取得到，不带颜色）
    ("G76", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst TONE_PADDING = { info: "pl-2" } as const;'), (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} ${TONE_PADDING[type]}`}>')], None, None, K_UNK),  # 根·拼进去对象里按组件参数取的一项（这个色调没有对应项）
    ("G77", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst TONE_PADDING = { success: "pl-2", info: "" } as const;'), (SUBMIT, '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '<div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""} ${TONE_PADDING[which]}`}>')], None, None, K_UNK),  # 根·拼进去对象里按认不出的变量取一项
    ("G78", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { memo, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nfunction BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n', '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nconst BAlert = memo(function BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n'), (SUBMIT, '  );\n}\n\n/** 招标文件上传拖放区', '  );\n});\n\n/** 招标文件上传拖放区')], None, None, 等价),  # 组件写法·包在 memo 里
    ("G79", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { memo, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nfunction BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n', '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nconst BAlert = memo(function BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n'), (SUBMIT, '  );\n}\n\n/** 招标文件上传拖放区', '  );\n});\n\n/** 招标文件上传拖放区'), (SUBMIT, '                  className="mb-5"\n                  title={`检测到本地草稿', '                  className="mb-5 opacity-60"\n                  title={`检测到本地草稿')], None, None, K_DIM),  # 组件写法·包在 memo 里，调用处带透明度
    ("G80", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { forwardRef, memo, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nfunction BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n', '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nconst BAlert = memo(\n  forwardRef<HTMLDivElement>(function BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n'), (SUBMIT, '  );\n}\n\n/** 招标文件上传拖放区', '  );\n  }),\n);\n\n/** 招标文件上传拖放区')], None, None, 等价),  # 组件写法·包在 memo(forwardRef()) 里
    ("G81", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { Component, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nfunction BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n', '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nclass BAlert extends Component<{\n type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}> {\n  render() {\n    const { type, title, children, className } = this.props;\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n'), (SUBMIT, '  );\n}\n\n/** 招标文件上传拖放区', '  );\n  }\n}\n\n/** 招标文件上传拖放区')], None, None, 等价),  # 组件写法·类组件，从 this.props 解构
    ("G82", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { Component, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nfunction BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n', '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nclass BAlert extends Component<{\n type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}> {\n  render() {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${this.props.type} b-alert--readable${this.props.className ? " " + this.props.className : ""}`}>\n'), (SUBMIT, '  );\n}\n\n/** 招标文件上传拖放区', '  );\n  }\n}\n\n/** 招标文件上传拖放区')], None, None, 等价),  # 组件写法·类组件，直接用 this.props
    ("G83", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { Component, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nfunction BAlert({ type, title, children, className }: {\n  type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}) {\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n', '/** el-alert 的原生等价（EP 四色调 + show-icon） */\nclass BAlert extends Component<{\n type: "info" | "warning" | "success" | "error";\n  title?: React.ReactNode;\n  children?: React.ReactNode;\n  className?: string;\n}> {\n  render() {\n    const { type, title, children, className } = this.props;\n  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>\n'), (SUBMIT, '  );\n}\n\n/** 招标文件上传拖放区', '  );\n  }\n}\n\n/** 招标文件上传拖放区'), (SUBMIT, '                  className="mb-5"\n                  title={`检测到本地草稿', '                  className="mb-5 opacity-60"\n                  title={`检测到本地草稿')], None, None, K_DIM),  # 组件写法·类组件，调用处带透明度
    ("G84", [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return <div className="wrap-a">{children}<button type="button" onClick={() => { const a = React.createElement("a", { href: "#" }); }}>导出</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, 等价),  # 外层组件·事件处理属性里现写的函数里 React.createElement
    ("G85", [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return <div className="wrap-a">{children}<button type="button" onClick={() => { void jsx("a", {}); }}>导出</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, 等价),  # 外层组件·事件处理属性里现写的函数里 jsx()
    ("G86", [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return <div className="wrap-a">{children}<button type="button" onClick={exportCsv}>导出</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}'), (SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  const exportCsv = () => { const a = React.createElement("a"); };\n  return <div className="wrap-a">{children}<button type="button" onClick={exportCsv}>导出</button></div>;\n}\n\nfunction BidSubmitInner() {')], None, None, 等价),  # 外层组件·事件处理属性里调别的函数
    ("G87", [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap({ children }: { children?: any }) {\n  return <div className="wrap-a">{cloneElement(children, { className: "x" })}</div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, K_UNK),  # 外层组件·渲染 children 的地方用 cloneElement
    ("G88", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst NOTES = { a: "文字", b: <em className="text-foreground/60">乙</em> };\nconst which = "a" as const;'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{NOTES[which]}</span>')], None, None, 等价),  # 下标·下标取得到值，指着不带色的那一项
    ("G89", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst NOTES = { a: "文字", b: <em className="text-foreground/60">乙</em> };\nconst which = "b" as const;'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{NOTES[which]}</span>')], None, None, K_COL),  # 下标·下标取得到值，指着带色的那一项
    ("G90", [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst NOTES = { a: "文字", b: <em className="text-foreground/60">乙</em> };\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">{NOTES[which]}</span>')], None, None, K_UNK),  # 下标·下标取不到值（报认不出）
    ("G91", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { Component, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, 'function BidSubmitInner() {', 'class RecoveryWrap extends Component<{ children?: any }> {\n  exportCsv() { const a = React.createElement("a"); }\n  render() {\n    const { children } = this.props;\n    return <div className="wrap-a">{children}<button type="button" onClick={this.exportCsv}>导出</button></div>;\n  }\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, 等价),  # 外层组件是类组件·onClick={this.exportCsv}，方法里 React.createElement
    ("G92", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { Component, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, 'function BidSubmitInner() {', 'class RecoveryWrap extends Component<{ children?: any }> {\n  exportCsv = () => { const a = React.createElement("a"); };\n  render() {\n    const { children } = this.props;\n    return <div className="wrap-a">{children}<button type="button" onClick={this.exportCsv}>导出</button></div>;\n  }\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, 等价),  # 外层组件是类组件·onClick={this.exportCsv}，类属性写的箭头函数里 React.createElement
    ("G93", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { Component, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, 'function BidSubmitInner() {', 'class RecoveryWrap extends Component<{ children?: any }> {\n  exportCsv() { void 0; }\n  backup() { const a = React.createElement("a"); }\n  render() {\n    const { children } = this.props;\n    return <div className="wrap-a">{children}<button type="button" onClick={this.exportCsv}>导出</button></div>;\n  }\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, K_UNK),  # 外层组件是类组件·onClick={this.exportCsv}，别的方法里 React.createElement
    ("G94", [(SUBMIT, 'import { Suspense, useEffect, useRef, useState } from "react";', 'import { Component, Suspense, useEffect, useRef, useState } from "react";'), (SUBMIT, 'function BidSubmitInner() {', 'class RecoveryWrap extends Component<{ children?: any }> {\n  noop() { void 0; }\n  render() {\n    const { children } = this.props;\n    return <div className="wrap-a">{React.createElement("section", null, children)}<button type="button" onClick={this.noop}>导出</button></div>;\n  }\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap>\n              )}')], None, None, K_UNK),  # 外层组件是类组件·render 里 React.createElement（不在事件处理里）
    # ── RC：第三位评审者第三轮续审的 14 个样本（编号用 RC：E3 开头的会和上一轮的 E30–E37 混在一起，按前缀只跑一组时不方便；
    #    W 这个字母在上面留给第二位评审者第二轮那一组——那一组的编号其实是 N 开头）。第三位评审者第三轮续审（对着第六版草稿）的 14 个样本，
    #    照报告原样搬过来、逐条登记处置（他的原号记在注释里）。处置：
    #    必改 1（F1，内联箭头转一道的事件处理）、必改 2（F2，数组的余项）、必改 3（M1，组件参数上 +=）、必改 4（M2、M4，SVG 的字上写透明度属性）、
    #    建议 1（M3，裸标签 text { fill }）——第六版漏网或误报，这一版起照评审者的期望；建议 2（F3，别的函数里同名的 +=）、建议 3（S3，hue-rotate 整数圈）同上；
    #    复核用的对照（R1、R2 等）——照旧 ──
    ('RC01', [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += " opacity-60";\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, K_DIM),  # V6-R1-上轮必改1-let 变量 += opacity-60
    ('RC02', [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\n\nconst ROOT_STYLE = { style: { opacity: 0.6 } };'), (SUBMIT, '    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`} {...ROOT_STYLE}>')], None, None, K_UNK),  # V6-R2-上轮必改2-根节点展开属性注入 style
    ('RC03', [(BIDS, APPEND, '\n.b-alert--readable { filter: drop-shadow(0 1px 1px rgba(15, 42, 81, 0.08)); }\n')], None, None, 等价),  # V6-R3-上轮建议5-drop-shadow 不再拦
    ('RC04', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap3({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside className="opacity-60">旧版提示</aside>\n      {["draft"].map((it) => (\n        <section key={it}>{children}</section>\n      ))}\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap3>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap3>\n              )}')], None, None, K_DIM),  # V6-R4-上轮建议6-全查报话不再说外面包着
    ('RC05', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: (n: number) => void }) {\n  const fire = (n: number) => {\n    onDone?.(n);\n  };\n  return <div className="step-bar"><button type="button" className="backup-btn" onClick={() => fire(1)}>第一步</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, 'const [showRecovery, setShowRecovery] = useState(false);', 'const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已到第一步</em>)} />')], None, None, 等价),  # V6-F1-事件处理经内联箭头包一层本文件函数调用
    ('RC06', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const [first, ...others] = ["a", "b", "c"];\n  return <div className="step-bar">{first}<button type="button" className="backup-btn" onClick={onDone}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, 'const [showRecovery, setShowRecovery] = useState(false);', 'const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # V6-F2-组件里有无关的数组 rest 解构
    ('RC07', [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\n\nfunction padCls(rootCls: string, n: number): string {\n  rootCls += ` pad-${n}`;\n  return rootCls;\n}'), (SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  return (\n    <div className={`b-alert ${rootCls}`}>')], None, None, 等价),  # V6-F3-别的函数里同名的 += 污染根节点取值
    ('RC08', [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  className += " opacity-60";\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>')], None, None, K_DIM),  # V6-M1-组件参数 className 上 += opacity-60
    ('RC09', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fill-opacity="0.45" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # V6-M2-svg 文字用 fill-opacity 展示属性
    ('RC10', [(BIDS, APPEND, '\ntext { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # V6-M3-样式表裸标签规则给 text 设 fill
    ('RC11', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text opacity="0.45" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # V6-M4-svg 文字用 opacity 展示属性
    ('RC12', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-foreground/60">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # V6-S1-对照-小字加淡色工具类
    ('RC13', [(BIDS, APPEND, '\n.b-alert--readable { filter: drop-shadow(0 1px 1px #0f2a51) grayscale(0) opacity(1); }\n')], None, None, 等价),  # V6-S2-组合滤镜全是等于不变的
    ('RC14', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(360deg); }\n')], None, None, 等价),  # V6-S3-hue-rotate 360deg 视觉等于不变
    # ── S：自己照第七版、第八版的新规矩配的十八批（样本文件 dbg/probe-v7a…i.json、round4/probe-v8a…f.json、round8/probe-v8g.json、round9/probe-v8j.json，送审之前先自己配的）。「指望」：等价＝不该报（对照）；K_×＝应当挂、原因里要有那一句 ──
    #    S001–S035（第一批 probe-v7a）：样式表给提示条里面的元素设透明度、给 SVG 的字设 fill-opacity 的各种写法；SVG 的字上写透明度属性；
    #    裸标签规则 text { fill }；hue-rotate 整数圈；滤镜嵌套括号
    #    S036–S071（第二批 probe-v7b）：事件处理链（useCallback、递归、几个函数互相调）、解构余项、+= 的作用域、SVG 字的工具类透明度、包着提示条的组件
    #    S072–S119（第三批 probe-v7c）：工具类里的滤镜、动画、任意值属性；样式表里的动画、-webkit-text-fill-color
    #    S120–S153（第四批 probe-v7d）：文字颜色的各种工具类写法；Tailwind 4 里不存在的 fill-opacity-*；滤镜工具类的取值；蒙版
    #    S154–S206（第五批 probe-v7e）：SVG 的字在别的本文件组件里画、引用处外面带着的类；包着提示条的组件带 fill、fill-opacity；根节点的蒙版；里面元素的动画
    #    S207–S209（第六批 probe-v7f）：取不到名字的事件处理用的函数（按设计多报）；对象上的属性是函数
    #    S210–S224（第七批 probe-v7g）：给第七版每条新规矩配双变异体、反证时补的对照（声明的名字不算用到；SVG 的字上透明度等于 1；
    #    [fill:none]、fill-current 这些等于不画的、跟着外面用的；[opacity:1]；样式表里只写 stroke-opacity 的）
    #    S225–S228（第八批 probe-v7h）：「声明里的名字不算用到」那几行配反证用的对照（没解构的 props、内层函数同名的变量、children 没解构的包层组件）
    #    S229–S230（第九批 probe-v7i）：两处边界、一处等于不变的对照（调用处上头的元素带 fill 的不查；不带数字的 hue-rotate）
    #    S231–S286（第十批 probe-v8a）：svg、g 用展示属性包着本文件组件画的字（含引用处在 svg 里面时带进定义）；类组件的构造器；
    #    样式表和工具类里带 -webkit- 前缀的、简写长写的先后和 !important；animate-[…]；标签上的 filter、mask 属性；[filter:none]
    #    S287–S303（第十一批 probe-cls）：类组件的事件处理用的函数（构造器里绑回自己、构造器里赋箭头函数、类属性箭头函数）、换名字交给别处用的
    #    S304–S312（第十二批 probe-v8b）：同一个本文件组件在 svg 外面、里面各用到一处（带着 svg 再进一遍定义）
    #    S313–S338（第十三批 probe-v8c）：样式表里 filter、蒙版的先后和 !important、带前缀的动画先后；工具类 animate-[…] 带 !important 的；
    #    换了名字、绑了副本以后在渲染的路上用到的（别名套别名、里层的写在前面）；画字的组件只写在事件处理里；画字的组件经一个常量转一手
    #    S339–S354（第十四批 probe-v8d）：工具类里带 -webkit- 前缀的方括号属性、带前缀的属性名大小写不分、[filter:…] 带 !important 的（Tailwind 4.3.0 实际编译对过）
    #    S355–S359（第十五批 probe-v8e）：字写在自己的 JSX 里面的那一层带的 fill-、stroke- 工具类、[fill-opacity:…]、opacity-50
    #    S360–S367（第十六批 probe-v8f）：配双变异体时补的——换了名字、取了绑定副本以后在渲染的路上用、原名只交给事件处理的四种（挂），
    #    和四个样式表样本：animation 简写在前、animation-name: none !important 在后的对照（过）、两条都带 !important 的先后各一个（后写的赢；过、挂各一）、
    #    filter: blur(0em) 的对照（参数是 0 的，单位认不出也算没变）
    #    S368–S379（第十七批 probe-v8g）：定稿全量自查挑出两处多报以后改的那一行的正反例——只淡图标的规则（三种选择器形状、模糊、图标的类和别的类写在一起）不拦；
    #    短标题的类设透明度拦（短标题是字）；给图标里面的 span 设透明度拦；图标里面换成 SVG 画的字时图标的类设透明度、模糊拦；图标那个位置放了字拦；
    #    图标上另有别的类、给那个类设透明度照拦
    #    S380–S395（第十八批 probe-v8j）：修第八轮必改 1（iconKeeperWrapsText 自闭合本文件组件 + children/dangerouslySetInnerHTML 属性）的正反例——
    #    本文件纯 SVG 图标/包装导入图标/空片 SVG/返回 null/递归组件不误拦；返回字符串、memo、memo(forwardRef)、类组件 render、套另一自闭合组件、三元分支、
    #    对象属性组件 <UI.Txt />、Icon 三元一支换成本文件字组件、自闭合 dangerouslySetInnerHTML、图标内自闭合 span 带 children、返回参数字各拦
    #    （第七轮评审者照 R18–R21 变出来的 19 个登记在 RG 组；第八轮 24 个登记在 RH 组）
    ('S001', [(BIDS, APPEND, '\n.b-draft-note { opacity: 0.5; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-draft-note">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIMRULE),  # 样式表的类里 opacity: 0.5，小字带着这个类
    ('S002', [(BIDS, APPEND, '\n.b-draft-note { filter: blur(1px); }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-draft-note">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIMRULE),  # 样式表的类里 filter: blur(1px)，小字带着这个类
    ('S003', [(BIDS, APPEND, '\n.b-draft-note { fill-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIMRULE),  # 样式表的类里 fill-opacity: 0.45，SVG 的字带着这个类
    ('S004', [(BIDS, APPEND, '\n.b-draft-note { opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIMRULE),  # 样式表的类里 opacity: 0.45，SVG 的字带着这个类
    ('S005', [(BIDS, APPEND, '\n.b-draft-note { stroke: #333; stroke-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # 样式表的类里 stroke-opacity: 0.45，SVG 的字带着这个类
    ('S006', [(BIDS, APPEND, '\ntext { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # 裸标签 text { fill }
    ('S007', [(BIDS, APPEND, '\nsvg text { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：svg text { fill }（带着标签上下文的选择器，口径是不查）
    ('S008', [(BIDS, APPEND, '\n.b-alert text { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # .b-alert text { fill }
    ('S009', [(BIDS, APPEND, '\nsvg { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # svg { fill }（里面画着字的 svg）
    ('S010', [(BIDS, APPEND, '\n* { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # * { fill }
    ('S011', [(BIDS, APPEND, '\ntext { fill-opacity: 0.4; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIMRULE),  # text { fill-opacity: 0.4 }
    ('S012', [(BIDS, APPEND, '\ntext { opacity: 0.4; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIMRULE),  # text { opacity: 0.4 }
    ('S013', [(BIDS, APPEND, '\ntext { fill: none; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # text { fill: none }
    ('S014', [(BIDS, APPEND, '\ntext { fill: currentColor; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # text { fill: currentColor }
    ('S015', [(BIDS, APPEND, '\nspan.b-alert-title { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：别的标签的裸标签规则 span.b-alert-title { fill }（管不到字）
    ('S016', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fill-opacity="0.45" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # 标签上 fill-opacity="0.45"
    ('S017', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text opacity="0.45" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # 标签上 opacity="0.45"
    ('S018', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text stroke="#333" strokeOpacity="0.45" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # 标签上 strokeOpacity="0.45"
    ('S019', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fillOpacity={0.45} fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # 标签上 fillOpacity={0.45}
    ('S020', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text opacity="1" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 标签上 opacity="1"
    ('S021', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text opacity={1} fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 标签上 opacity={1}
    ('S022', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text opacity="100%" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 标签上 opacity="100%"
    ('S023', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fillOpacity="1" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 标签上 fillOpacity="1"
    ('S024', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text opacity={someVar} fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_UNK),  # 标签上 opacity={someVar}（认不出）
    ('S025', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" opacity="0.45"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # 外面一层 svg 上 opacity="0.45"，字在里面
    ('S026', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fillOpacity="0.45"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, K_DIM),  # 外面一层 g 上 fillOpacity="0.45"，字在里面
    ('S027', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span><svg width="12" height="12"><path opacity="0.2" d="M0 0h1v1z" /></svg>')], None, None, 等价),  # 路径上的 opacity（path opacity="0.2"，不是字）
    ('S028', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(360deg); }\n')], None, None, 等价),  # hue-rotate(360deg)
    ('S029', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(1turn); }\n')], None, None, 等价),  # hue-rotate(1turn)
    ('S030', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(400grad); }\n')], None, None, 等价),  # hue-rotate(400grad)
    ('S031', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(-360deg); }\n')], None, None, 等价),  # hue-rotate(-360deg)
    ('S032', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(720deg); }\n')], None, None, 等价),  # hue-rotate(720deg)
    ('S033', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(180deg); }\n')], None, None, K_DIMRULE),  # hue-rotate(180deg)
    ('S034', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(1.5turn); }\n')], None, None, K_DIMRULE),  # hue-rotate(1.5turn)
    ('S035', [(BIDS, APPEND, '\n.b-alert--readable { filter: hue-rotate(360); }\n')], None, None, K_DIMRULE),  # hue-rotate(360) 不带单位（规范里只有 0 能不带单位：整条无效）
    ('S036', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const go = useCallback(() => {\n    onDone?.();\n  }, []);\n  return <div className="step-bar"><button type="button" className="backup-btn" onClick={go}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 事件处理用的函数包在 useCallback 里
    ('S037', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: (n: number) => void }) {\n  const fire = (n: number) => {\n    if (n > 0) fire(n - 1);\n    else onDone?.(n);\n  };\n  return <div className="step-bar"><button type="button" className="backup-btn" onClick={() => fire(2)}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 事件处理用的函数自己调自己（递归）
    ('S038', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const a = () => { onDone?.(); };\n  const b = () => { a(); };\n  return <div className="step-bar"><button type="button" className="backup-btn" onClick={() => { b(); }}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 事件处理用的函数链：按钮调 b、b 调 a、a 里用 onDone
    ('S039', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => any }) {\n  const fmt = () => {\n    onDone?.();\n    return null;\n  };\n  return <div className="step-bar">{fmt()}<button type="button" className="backup-btn" onClick={fmt}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => <em className="text-foreground/60">已到第一步</em>} />')], None, None, K_COL),  # 同一个函数既当事件处理、渲染的路上也调（它里面用 onDone）：渲染属性，进去查
    ('S040', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const fire = () => {\n    onDone?.();\n  };\n  return <div className="step-bar"><button type="button" className="backup-btn" onClick={fire}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 对照：同一个函数只当事件处理（属性里写着名字），它里面用 onDone
    ('S041', [(SUBMIT, 'function BidSubmitInner() {', 'class StepBar extends React.Component<{ onDone?: () => void }> {\n  fire = () => {\n    this.props.onDone?.();\n  };\n  render() {\n    return <div className="step-bar"><button type="button" className="backup-btn" onClick={this.fire}>完成</button></div>;\n  }\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 对照：类组件的方法当事件处理（onClick={this.fire}），方法里用 onDone
    ('S042', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const fire = () => {\n    return "x";\n  };\n  return <div className="step-bar">{fire()}<button type="button" className="backup-btn" onClick={fire}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 事件处理用的函数在渲染的路上也被调到、可它不用 onDone：和渲染属性不相干，不进去查
    ('S043', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const pick = ({ a, ...rest }: any) => rest;\n  return <div className="step-bar" data-x={pick({})}><button type="button" className="backup-btn" onClick={onDone}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 嵌在里面的辅助函数的参数上留着余项（和 props 不相干）
    ('S044', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const { title, ...rest } = { title: "a", b: 1 };\n  return <div className="step-bar" data-x={rest.b}><button type="button" className="backup-btn" onClick={onDone}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 从别的对象上解构时留着余项（不是 props）
    ('S045', [(SUBMIT, 'function BidSubmitInner() {', 'class StepBar extends React.Component<{ onDone?: () => any }> {\n  render() {\n    const { title, ...rest } = this.props;\n    return <div className="step-bar" {...rest}>完成</div>;\n  }\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => <em className="text-foreground/60">已到第一步</em>} />')], None, None, K_UNK),  # 类组件里从 this.props 解构时留着余项、交下去：分不清，当渲染属性
    ('S046', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ box }: { box?: any; onDone?: () => any }) {\n  const { title, ...rest } = box ?? {};\n  return <div className="step-bar" {...rest}>完成</div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => <em className="text-foreground/60">已到第一步</em>} />')], None, None, K_UNK),  # 参数上嵌套解构里留着余项（{ box: { title, ...rest } }）：分不清，当渲染属性
    ('S047', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: any) {\n  const { onDone: { render } } = { onDone: { render: () => null } };\n  return <div className="step-bar">{render()}</div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => <em className="text-foreground/60">已到第一步</em>} />')], None, None, K_COL),  # 嵌套解构换了名字（{ onDone: { render } }）：分不清，当渲染属性
    ('S048', [(SUBMIT, 'function BidSubmitInner() {', 'class StepBar extends React.Component<{ onDone?: () => any }> {\n  render() {\n    const { props } = this;\n    return <div className="step-bar">{props.onDone?.()}</div>;\n  }\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => <em className="text-foreground/60">已到第一步</em>} />')], None, None, K_COL),  # 类组件里 const { props } = this; props.onDone?.()：按名字找得到
    ('S049', [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\n\nfunction padCls(rootCls: string, n: number): string {\n  rootCls += ` pad-${n}`;\n  return rootCls;\n}\n'), (SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  return (\n    <div className={`b-alert ${rootCls}`}>\n')], None, None, 等价),  # 别的函数的参数同名（padCls(rootCls) 里 +=）：不接到根节点上
    ('S050', [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\n\nfunction padCls(n: number): string {\n  let rootCls = "pad";\n  rootCls += " opacity-60";\n  return rootCls;\n}\n'), (SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  return (\n    <div className={`b-alert ${rootCls}`}>\n')], None, None, 等价),  # 别的函数里自己声明的同名变量上 +=：不接到根节点上
    ('S051', [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  rootCls += " opacity-60";\n  return (\n    <div className={`b-alert ${rootCls}`}>\n')], None, None, K_DIM),  # 对照：组件里声明的同名变量上 += opacity-60：接上去，报
    ('S052', [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  const pad = () => {\n    rootCls += " opacity-60";\n  };\n  pad();\n  return (\n    <div className={`b-alert ${rootCls}`}>\n')], None, None, K_DIM),  # 组件里面嵌着的函数里给组件的变量 += opacity-60：是同一个变量，接上去报
    ('S053', [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\n\nlet rootCls = "x";\n'), (SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  rootCls += " opacity-60";\n  return (\n    <div className={`b-alert ${rootCls}`}>\n')], None, None, K_DIM),  # 整个文件最外层声明的变量，组件里给它 += opacity-60：接上去报
    ('S054', [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  if (className) rootCls += " is-custom";\n  else rootCls += " is-plain";\n  return (\n    <div className={`b-alert ${rootCls}`}>\n')], None, None, 等价),  # if 的两支各接一句、都不碍事
    ('S055', [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  let rootCls = `b-alert--${type} b-alert--readable${className ? " " + className : ""}`;\n  if (className) rootCls += " opacity-60";\n  return (\n    <div className={`b-alert ${rootCls}`}>\n')], None, None, K_DIM),  # if 的一支里接上 opacity-60
    ('S056', [(SUBMIT, 'function BidSubmitInner() {', 'class ClsPad {\n  static pad(className: string) {\n    className += " opacity-60";\n    return className;\n  }\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + ClsPad.pad(className) : ""}`}>\n')], None, None, K_UNK),  # 别的类的静态方法的参数同名，根节点里调它加工 className（参数上 +=）：那个 += 不接——调它得来的字本来就取不到，报认不出
    ('S057', [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\n\nfunction padCls(className: string): string {\n  className += " opacity-60";\n  return className;\n}\n'), (SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + className : ""}`}>', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  return (\n    <div className={`b-alert b-alert--${type} b-alert--readable${className ? " " + padCls(className) : ""}`}>\n')], None, None, K_DIM),  # 调本文件别的函数加工 className、那个函数里给同名参数 += opacity-60：那个 += 不接（调它得来的字取不到，照旧报认不出）
    ('S058', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="fill-opacity-50" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 工具类 fill-opacity-50（Tailwind 4 里没有这种工具类）
    ('S059', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="fill-opacity-[0.5]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 工具类 fill-opacity-[0.5]（同上）
    ('S060', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="[fill-opacity:0.5]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # 任意值 [fill-opacity:0.5]
    ('S061', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="stroke-opacity-50" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 工具类 stroke-opacity-50（同上）
    ('S062', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="fill-opacity-100" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：工具类 fill-opacity-100
    ('S063', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="opacity-100" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：工具类 opacity-100
    ('S064', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="opacity-60" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # 工具类 opacity-60（字上）
    ('S065', [(BIDS, APPEND, '\n.b-alert--readable { filter: blur(calc(1px + 2px)); }\n')], None, None, K_DIMRULE),  # blur(calc(1px + 2px))：认不出效果，算
    ('S066', [(BIDS, APPEND, '\n.b-alert--readable { filter: blur(calc(calc(1px))); }\n')], None, None, K_DIMRULE),  # blur(calc(calc(1px)))：括号嵌两层，认不出，算
    ('S067', [(BIDS, APPEND, '\n.b-alert--readable { filter: opacity(calc(1)); }\n')], None, None, K_DIMRULE),  # opacity(calc(1))：括号里是 calc 的认不出效果，算
    ('S068', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap4({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside className="opacity-60">旧版提示</aside>\n      <section>{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap4>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap4>\n              )}')], None, None, 等价),  # 包着提示条的组件({ children })：并排的 aside 带透明度，够不着提示条，不算
    ('S069', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap4({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside className="opacity-60">旧版提示</aside>\n      <section className="opacity-60">{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap4>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap4>\n              )}')], None, None, K_DIM),  # 包着提示条的组件({ children })：包着的那一层 section 带透明度，算
    ('S070', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap4({ children: kids }: { children?: any }) {\n  return (\n    <div>\n      <aside className="opacity-60">旧版提示</aside>\n      <section>{kids}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap4>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap4>\n              )}')], None, None, K_DIM),  # 包着提示条的组件({ children: kids }，渲染的也是 kids)：换了名字，认不出 kids 是不是它，全查
    ('S071', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap4({ children: kids }: { children?: any }) {\n  return (\n    <div>\n      <aside className="opacity-60">旧版提示</aside>\n      <section>{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap4>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap4>\n              )}')], None, None, 等价),  # 对照：参数换了名字 kids、可渲染的还是 children（认不出渲染的是什么），并排的 aside 不算
    ('S072', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur-sm">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 blur-sm
    ('S073', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur-[2px]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 blur-[2px]
    ('S074', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 blur
    ('S075', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs brightness-50">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 brightness-50
    ('S076', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs brightness-[.6]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 brightness-[.6]
    ('S077', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs contrast-50">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 contrast-50
    ('S078', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs saturate-50">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 saturate-50
    ('S079', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs grayscale">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 grayscale
    ('S080', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs invert">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 invert
    ('S081', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs sepia">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 sepia
    ('S082', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs hue-rotate-90">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 hue-rotate-90
    ('S083', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-pulse">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 animate-pulse
    ('S084', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-ping">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 animate-ping
    ('S085', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur-none">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 blur-none
    ('S086', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs brightness-100">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 brightness-100
    ('S087', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs contrast-100">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 contrast-100
    ('S088', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs saturate-100">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 saturate-100
    ('S089', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs grayscale-0">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 grayscale-0
    ('S090', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs invert-0">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 invert-0
    ('S091', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs sepia-0">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 sepia-0
    ('S092', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs hue-rotate-0">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 hue-rotate-0
    ('S093', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs drop-shadow-sm">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 drop-shadow-sm
    ('S094', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs backdrop-blur-sm">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 backdrop-blur-sm
    ('S095', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-spin">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 animate-spin
    ('S096', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-bounce">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 animate-bounce
    ('S097', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [color:rgba(0,0,0,0.4)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 任意值 [color:rgba(0,0,0,0.4)]
    ('S098', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [opacity:.5]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 任意值 [opacity:.5]
    ('S099', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:blur(1px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 任意值 [filter:blur(1px)]
    ('S100', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [animation:fade_1s]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 任意值 [animation:fade_1s]
    ('S101', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [color-mix]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 任意值 [color-mix]
    ('S102', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-transparent">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 任意值 text-transparent
    ('S103', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-foreground/60">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 任意值 text-foreground/60
    ('S104', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs opacity-[0.6]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 任意值 opacity-[0.6]
    ('S105', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs opacity-50">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 任意值 opacity-50
    ('S106', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs decoration-transparent">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：decoration-transparent（下划线的颜色，和字不相干）
    ('S107', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-opacity-100">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # text-opacity-100（Tailwind 3 的写法；text- 开头认不出的一律当颜色，按设计拦）
    ('S108', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [fill-opacity:0.5]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：[fill-opacity:0.5] 写在 span 上（不是 SVG 的字，什么都不碍）
    ('S109', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [color:inherit]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：[color:inherit]（和颜色、透明度不相干，或者另有约定）
    ('S110', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [letter-spacing:1px]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：[letter-spacing:1px]（和颜色、透明度不相干，或者另有约定）
    ('S111', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs line-clamp-2">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：line-clamp-2（和颜色、透明度不相干，或者另有约定）
    ('S112', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs truncate">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：truncate（和颜色、透明度不相干，或者另有约定）
    ('S113', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs sr-only">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：sr-only（和颜色、透明度不相干，或者另有约定）
    ('S114', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs invisible">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：invisible（和颜色、透明度不相干，或者另有约定）
    ('S115', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs hidden">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：hidden（和颜色、透明度不相干，或者另有约定）
    ('S116', [(BIDS, APPEND, '\n@keyframes fadeSoft { to { opacity: 0.4; } }\n.b-alert--readable { animation: fadeSoft 1s forwards; }\n')], None, None, K_DIMRULE),  # 样式表：根节点的规则里写 animation（认不出动画里改没改透明度、颜色）
    ('S117', [(BIDS, APPEND, '\n.b-alert--readable { animation: none; }\n')], None, None, 等价),  # 样式表：根节点的规则里 animation: none
    ('S118', [(BIDS, APPEND, '\n.b-alert-body { -webkit-text-fill-color: transparent; }\n')], None, None, K_HAND + [(TA7, A, '放正文的容器自己不设文字颜色——')]),  # 样式表：-webkit-text-fill-color: transparent 让字透明
    ('S119', [(BIDS, APPEND, '\n.b-alert--readable { color: rgba(25, 25, 25, 0.4); }\n')], None, None, [(TA7, A, '排在最后的是可读修饰类那一条，值')]),  # 样式表：color 带透明度 rgba(25,25,25,0.4) 写在根节点的规则里
    ('S120', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-[#999999]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 text-[#999999]
    ('S121', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-[color:var(--x)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 text-[color:var(--x)]
    ('S122', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-(--my-color)">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 text-(--my-color)
    ('S123', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-[rgb(120_120_120)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 text-[rgb(120_120_120)]
    ('S124', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs !text-foreground/60">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 !text-foreground/60
    ('S125', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs hover:text-foreground/60">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 hover:text-foreground/60
    ('S126', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-neutral-400">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 text-neutral-400
    ('S127', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-white/40">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 text-white/40
    ('S128', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs group-hover:text-gray-300">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_COL),  # 工具类 group-hover:text-gray-300
    ('S129', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs text-shadow-sm">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：text-shadow-sm（字的投影，不碍）
    ('S130', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="fill-opacity-50" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # fill-opacity-50（Tailwind 4 里没有这个工具类，什么都不设）
    ('S131', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="stroke-opacity-40" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # stroke-opacity-40（同上）
    ('S132', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="fill-opacity-[0.5]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # fill-opacity-[0.5]（同上）
    ('S133', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="[fill-opacity:0.5]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # [fill-opacity:0.5]（任意值属性：真的设了）
    ('S134', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="[stroke-opacity:0.5]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # [stroke-opacity:0.5]
    ('S135', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="[fill-opacity:1]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # [fill-opacity:1]
    ('S136', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="fill-red-500/50" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # fill-red-500/50（颜色带一半透明）
    ('S137', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="[fill:rgba(0,0,0,0.4)]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # [fill:rgba(0,0,0,0.4)]
    ('S138', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur-[0]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # blur-[0]
    ('S139', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur-[0px]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # blur-[0px]
    ('S140', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs brightness-[100%]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # brightness-[100%]
    ('S141', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs brightness">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # brightness（Tailwind 4 里没有不带数字的写法）
    ('S142', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs hue-rotate-360">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # hue-rotate-360
    ('S143', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs hue-rotate-[1turn]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # hue-rotate-[1turn]
    ('S144', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs hue-rotate-[180deg]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # hue-rotate-[180deg]
    ('S145', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # blur-xs
    ('S146', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur-(--b)">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # blur-(--b)
    ('S147', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs blur-[calc(1px_+_2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # blur-[calc(1px_+_2px)]
    ('S148', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-none">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # animate-none
    ('S149', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-fade-in">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # animate-fade-in（主题里自定义的动画，认不出）
    ('S150', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [animation-name:fade]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # [animation-name:fade]
    ('S151', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [mask-image:linear-gradient(to_right,black,transparent)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # [mask-image:linear-gradient(to_right,black,transparent)]
    ('S152', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [mask:none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # [mask:none]
    ('S153', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [letter-spacing:1px]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # [letter-spacing:1px]
    ('S154', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint"><DraftHint /></span>')], None, None, K_COL),  # P01 引用处外面一层 span 带 b-paint（样式表里 fill），字在 DraftHint 里用 SVG 画
    ('S155', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint"><DraftHint /></span>')], None, None, K_DIMRULE),  # P02 同上，样式表里 fill-opacity: 0.45
    ('S156', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { stroke: #333; stroke-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint"><DraftHint /></span>')], None, None, K_COL),  # P03 同上，样式表里 stroke 加 stroke-opacity: 0.45
    ('S157', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftNote() {\n  return <span className="text-xs">{"草稿仅含报价等文字信息，标书文件需重新选择"}</span>;\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint"><DraftNote /></span>')], None, None, 等价),  # P04 对照：字是普通的字（DraftNote），外面一层带 b-paint（fill 管不到普通的字）
    ('S158', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: currentColor; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint"><DraftHint /></span>')], None, None, 等价),  # P05 对照：fill: currentColor
    ('S159', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: none; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint"><DraftHint /></span>')], None, None, 等价),  # P06 对照：fill: none
    ('S160', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<DraftHint className="b-paint" />')], None, None, K_COL),  # P07 引用处就是组件本身（<DraftHint className="b-paint" />），样式表里 fill
    ('S161', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<DraftHint className="b-paint" />')], None, None, K_DIMRULE),  # P08 同上，样式表里 fill-opacity: 0.45
    ('S162', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div className="b-quiet"><DraftHint /></div>\n                    <div className="b-paint"><DraftHint /></div>')], None, None, K_COL),  # P09 同一个组件用两处：第一处外面是 b-quiet、第二处外面是 b-paint，只有 b-paint 设了 fill
    ('S163', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-quiet { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div className="b-quiet"><DraftHint /></div>\n                    <div className="b-paint"><DraftHint /></div>')], None, None, K_COL),  # P10 同上，只有 b-quiet 设了 fill
    ('S164', [(SUBMIT, 'function BidSubmitInner() {', 'function HintInner() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\nfunction HintOuter() {\n  return (\n    <div className="b-paint-b">\n      <HintInner />\n    </div>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint-b { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint-a"><HintOuter /></span>')], None, None, K_COL),  # P11 两层：span.b-paint-a 包着 HintOuter，HintOuter 渲染 div.b-paint-b 包着 HintInner，HintInner 画 SVG 的字；只有 b-paint-b 设了 fill
    ('S165', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\nfunction HintSlot() {\n  return <span className="b-paint"><DraftHint /></span>;\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<HintSlot />')], None, None, K_COL),  # P12 引用处外面没带类，第二个本文件组件（HintSlot）里面一层带 b-paint，它再渲染 DraftHint
    ('S166', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<DraftHint /><span className="b-paint">并排</span>')], None, None, 等价),  # P13 对照：并排的 span 带 b-paint（不包着引用处）
    ('S167', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<DraftHint />'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n              )}\n              <span className="b-paint"><DraftHint /></span>')], None, None, 等价),  # P14 对照：b-paint 的 fill 包着的引用处在提示条外面（并排在提示条后面）
    ('S168', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftNote() {\n  return <span className="text-xs">{"草稿仅含报价等文字信息，标书文件需重新选择"}</span>;\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { opacity: 0.5; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint"><DraftNote /></span>')], None, None, K_DIMRULE),  # P15 对照（本来就该报）：字是普通的字，外面一层 b-paint 的样式表规则里 opacity: 0.5
    ('S169', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { filter: blur(1px); }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint"><DraftHint /></span>')], None, None, K_DIMRULE),  # P16 对照（本来就该报）：SVG 的字在 DraftHint 里，外面一层 b-paint 的样式表规则里 filter: blur(1px)
    ('S170', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <span className="b-paint"><svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg></span>;\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<DraftHint />')], None, None, K_COL),  # P17 DraftHint 自己里面包着字的 span 带 b-paint（同一个定义里的祖先），样式表里 fill
    ('S171', [(BIDS, APPEND, '\n.b-draft-note { fill-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div className="b-draft-note"><svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg></div>')], None, None, K_DIMRULE),  # P18 提示条里面一层 div 带 b-draft-note，SVG 的字直接画在它里面，样式表里 fill-opacity: 0.45
    ('S172', [(BIDS, APPEND, '\n.b-draft-note { fill-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div className="b-draft-note">草稿仅含报价等文字信息，标书文件需重新选择</div>')], None, None, 等价),  # P19 对照：同上，div 里面是普通的字
    ('S173', [(SUBMIT, 'const DRAFT_PREFIX = "supplier_draft:";', 'const DRAFT_PREFIX = "supplier_draft:";\nconst draftHint = (\n  <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n);\n'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint">{draftHint}</span>')], None, None, K_COL),  # P20 模块顶层的一个常量（const draftHint = <svg>…</svg>），提示条里 {draftHint}，外面一层带 b-paint（fill）
    ('S174', [(SUBMIT, 'function BidSubmitInner() {', 'function renderHint() {\n  return <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>;\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint">{renderHint()}</span>')], None, None, K_COL),  # P21 一个函数返回 SVG 的字（renderHint()），提示条里调它，外面一层带 b-paint（fill）
    ('S175', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.b-paint { fill: #67c23a; }\n')], None, None, 等价),  # P22 对照：DraftHint 声明了、提示条里没用它（还是原来的小字），样式表里有 .b-paint { fill }
    ('S176', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="fill-[#67c23a]"><DraftHint /></span>')], None, None, K_COL),  # P23 引用处外面一层 span 带工具类 fill-[#67c23a]，字在 DraftHint 里用 SVG 画
    ('S177', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="[fill-opacity:0.45]"><DraftHint /></span>')], None, None, K_DIM),  # P24 引用处外面一层 span 带 [fill-opacity:0.45]
    ('S178', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<DraftHint className="fill-[#67c23a]" />')], None, None, K_COL),  # P25 引用处就是组件本身（<DraftHint className="fill-[#67c23a]" />）
    ('S179', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div><DraftHint /></div>\n                    <div className="fill-[#67c23a]"><DraftHint /></div>')], None, None, K_COL),  # P26 同一个组件用两处，第二处外面一层带 fill-[#67c23a]
    ('S180', [(SUBMIT, 'function BidSubmitInner() {', 'function HintInner() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\nfunction HintOuter() {\n  return (\n    <div className="stroke-[#333]">\n      <HintInner />\n    </div>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint-a"><HintOuter /></span>')], None, None, K_COL),  # P27 两层：HintOuter 渲染的那一层 div 带 stroke-[#333]
    ('S181', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftNote() {\n  return <span className="text-xs">{"草稿仅含报价等文字信息，标书文件需重新选择"}</span>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="fill-[#67c23a]"><DraftNote /></span>')], None, None, 等价),  # P28 对照：字是普通的字（DraftNote），外面一层带 fill-[#67c23a]（管不到普通的字）
    ('S182', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<DraftHint /><span className="fill-[#67c23a]">并排</span>')], None, None, 等价),  # P29 对照：并排的 span 带 fill-[#67c23a]
    ('S183', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="opacity-60"><DraftHint /></span>')], None, None, K_DIM),  # P30 对照（本来就该报，只报一次）：外面一层带 opacity-60，字在 DraftHint 里用 SVG 画
    ('S184', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="16" height="16"><path d="M0 0h16v16H0z" /></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="fill-[#67c23a]"><DraftHint /></span>')], None, None, 等价),  # P31 对照：外面一层带 fill-[#67c23a]，DraftHint 画的是图标（path，不是字）
    ('S185', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap5({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside>旧版提示</aside>\n      <section className="fill-[#67c23a]">{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap5>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap5>\n              )}'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # Q01 包着提示条的组件：包着的那一层 section 带 fill-[#67c23a]，提示条里有 SVG 画的字
    ('S186', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap5({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside>旧版提示</aside>\n      <section className="fill-[#67c23a]">{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap5>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap5>\n              )}')], None, None, 等价),  # Q02 对照：同上，提示条里没有 SVG 画的字
    ('S187', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap5({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside>旧版提示</aside>\n      <section className="[fill-opacity:0.5]">{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap5>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap5>\n              )}'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # Q03 包着提示条的组件：包着的那一层 section 带 [fill-opacity:0.5]，提示条里有 SVG 画的字
    ('S188', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap5({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside>旧版提示</aside>\n      <section className="[fill-opacity:0.5]">{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap5>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap5>\n              )}')], None, None, 等价),  # Q04 对照：同上，提示条里没有 SVG 画的字
    ('S189', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap5({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside>旧版提示</aside>\n      <section className="recovery-shell">{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap5>\n                <BAlert'), (BIDS, APPEND, '\n.recovery-shell { fill: #67c23a; }\n'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap5>\n              )}'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # Q05 包着提示条的组件：包着的那一层 section 带 recovery-shell（样式表里 fill），提示条里有 SVG 画的字
    ('S190', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap5({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside>旧版提示</aside>\n      <section className="recovery-shell">{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap5>\n                <BAlert'), (BIDS, APPEND, '\n.recovery-shell { fill: #67c23a; }\n'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap5>\n              )}')], None, None, 等价),  # Q06 对照：同上（样式表里 fill），提示条里没有 SVG 画的字
    ('S191', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap5({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside className="fill-[#67c23a]">旧版提示</aside>\n      <section>{children}</section>\n    </div>\n  );\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap5>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap5>\n              )}'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # Q07 包着提示条的组件：并排的 aside 带 fill-[#67c23a]（够不着提示条），提示条里有 SVG 画的字
    ('S192', [(BIDS, APPEND, '\n.b-alert--readable { mask-image: linear-gradient(to right, black, transparent); }\n')], None, None, K_DIMRULE),  # Q08 样式表：根节点的规则里 mask-image: linear-gradient(…)（认不出蒙版里改没改）
    ('S193', [(BIDS, APPEND, '\n.b-alert--readable { mask-image: none; }\n')], None, None, 等价),  # Q09 对照：根节点的规则里 mask-image: none
    ('S194', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-mask: none; mask: none; }\n')], None, None, 等价),  # Q10 样式表：根节点的规则里 mask: none（简写里还有别的东西也无所谓）
    ('S195', [(BIDS, APPEND, '\n@keyframes fade { to { opacity: 0.4; } }\n.b-alert--readable { animation-name: fade; }\n')], None, None, K_DIMRULE),  # Q11 样式表：根节点的规则里 animation-name: fade
    ('S196', [(BIDS, APPEND, '\n.b-alert--readable { animation-name: none; }\n')], None, None, 等价),  # Q12 对照：根节点的规则里 animation-name: none
    ('S197', [(BIDS, APPEND, '\n@keyframes fade { to { opacity: 0.4; } }\n.b-draft-note { animation: fade 1s; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-draft-note">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIMRULE),  # Q13 样式表：里面元素带的类里 animation: fade 1s
    ('S198', [(BIDS, APPEND, '\n.b-draft-note { animation: none; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-draft-note">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # Q14 对照：里面元素带的类里 animation: none
    ('S199', [(BIDS, APPEND, '\ntext { fill: #67c23a; }\n')], None, None, 等价),  # Q15 对照：裸标签 text { fill }，提示条里没有 SVG 画的字
    ('S200', [(BIDS, APPEND, '\n.b-alert text { fill: #67c23a; }\n')], None, None, 等价),  # Q16 对照：.b-alert text { fill }，提示条里没有 SVG 画的字
    ('S201', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><a fill="#67c23a"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></a></svg>')], None, None, K_COL),  # Q17 <a fill="#67c23a"> 里放着 SVG 的字
    ('S202', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g opacity="0.5"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, K_DIM),  # Q18 <g opacity="0.5"> 里放着 SVG 的字
    ('S203', [(BIDS, APPEND, '\n.b-alert--readable { fill-opacity: 0.4; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIMRULE),  # Q19 样式表：根节点的规则里 fill-opacity: 0.4，提示条里有 SVG 画的字
    ('S204', [(BIDS, APPEND, '\n.b-alert--readable { fill-opacity: 0.4; }\n')], None, None, 等价),  # Q20 对照：根节点的规则里 fill-opacity: 0.4，提示条里没有 SVG 画的字
    ('S205', [(BIDS, APPEND, '\n.b-alert--readable { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_COL),  # Q21 样式表：根节点的规则里 fill: #67c23a，提示条里有 SVG 画的字
    ('S206', [(BIDS, APPEND, '\n.b-alert--readable { fill: #67c23a; }\n')], None, None, 等价),  # Q22 对照：根节点的规则里 fill: #67c23a，提示条里没有 SVG 画的字
    ('S207', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone, dark }: { onDone?: () => void; dark?: boolean }) {\n  const go = dark\n    ? () => {\n        onDone?.();\n      }\n    : () => {};\n  return <div className="step-bar"><button type="button" className="backup-btn" onClick={go}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, K_COL),  # 对照（按设计多报）：事件处理用的函数写成三元的两支（取不到名字），里面用 onDone
    ('S208', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const go = (() => () => {\n    onDone?.();\n  })();\n  return <div className="step-bar"><button type="button" className="backup-btn" onClick={go}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, K_COL),  # 对照（按设计多报）：事件处理用的函数是立即执行的
    ('S209', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const actions = {\n    go: () => {\n      onDone?.();\n    },\n  };\n  return <div className="step-bar"><button type="button" className="backup-btn" onClick={actions.go}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 对象上的属性是函数、按钮 onClick={actions.go}、go 里用 onDone
    ('S210', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  const pick = (onDone: string) => "x";\n  return <div className="step-bar">{pick("a")}<button type="button" className="backup-btn" onClick={onDone}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 对照：事件处理的名字在定义里只作为别的声明的名字出现（内层函数的参数叫这个名字、没用到），不算读到
    ('S211', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text opacity="100%" className="" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：SVG 的字上 opacity="100%"
    ('S212', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fill-opacity="1.0" className="" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：SVG 的字上 fill-opacity="1.0"
    ('S213', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fillOpacity={1} className="" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：SVG 的字上 fillOpacity={1}
    ('S214', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="[fill:none]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：[fill:none] 写在 SVG 的字上
    ('S215', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="[fill:currentColor]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：[fill:currentColor] 写在 SVG 的字上
    ('S216', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="fill-current" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：工具类 fill-current 写在 SVG 的字上
    ('S217', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="stroke-inherit" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：工具类 stroke-inherit 写在 SVG 的字上
    ('S218', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="fill-transparent" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：工具类 fill-transparent 写在 SVG 的字上
    ('S219', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [opacity:1]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：[opacity:1] 写在小字上
    ('S220', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="[stroke-opacity:1]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：[stroke-opacity:1] 写在 SVG 的字上
    ('S221', [(BIDS, APPEND, '\n.b-draft-note { stroke-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIMRULE),  # 样式表的类里只写 stroke-opacity: 0.45（没写 stroke），SVG 的字带着这个类
    ('S222', [(BIDS, APPEND, '\n.b-draft-note { stroke-opacity: 1; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：样式表的类里只写 stroke-opacity: 1，SVG 的字带着这个类
    ('S223', [(BIDS, APPEND, '\n.b-draft-note { fill-opacity: 1; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text  className="b-draft-note" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：样式表的类里只写 fill-opacity: 1，SVG 的字带着这个类
    ('S224', [(BIDS, APPEND, '\n.b-draft-note { stroke-opacity: 0.45; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-draft-note">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：样式表的类里只写 stroke-opacity: 0.45，普通的字带着这个类（管不到普通的字）
    ('S225', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar(props: { id?: string; onDone?: () => void }) {\n  return <div className="step-bar" data-x={props.id}><button type="button" className="backup-btn" onClick={props.onDone}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 对照：没解构的参数叫 props，里面取 props.id（不是 on… 的那一项）、onDone 只交给自己的按钮
    ('S226', [(SUBMIT, 'function BidSubmitInner() {', 'function StepBar({ onDone }: { onDone?: () => void }) {\n  function pick() {\n    let onDone = "x";\n  }\n  return <div className="step-bar">{pick()}<button type="button" className="backup-btn" onClick={onDone}>完成</button></div>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>', '                    <SpButton variant="xs" onClick={discardRecovery}>丢弃</SpButton>\n                    <StepBar onDone={() => setStepTip(<em className="text-foreground/60">已完成</em>)} />')], None, None, 等价),  # 对照：定义里内层函数有一个同名、没人用的变量，不算读到
    ('S227', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap6(children: any) {\n  return (\n    <div>\n      <aside className="opacity-60">旧版提示</aside>\n      <section>{children}</section>\n    </div>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap6>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap6>\n              )}')], None, None, 等价),  # 对照：包着提示条的组件，children 这个参数没解构（function RecoveryWrap6(children)）：并排的 aside 带透明度，够不着提示条，不算
    ('S228', [(SUBMIT, 'function BidSubmitInner() {', 'function RecoveryWrap6({ children }: { children?: any }) {\n  return (\n    <div>\n      <aside className="opacity-60">旧版提示</aside>\n      <section>{children}</section>\n    </div>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '              {showRecovery && (\n                <BAlert', '              {showRecovery && (\n                <RecoveryWrap6>\n                <BAlert'), (SUBMIT, '                  </div>\n                </BAlert>\n              )}', '                  </div>\n                </BAlert>\n                </RecoveryWrap6>\n              )}')], None, None, 等价),  # 对照：包着提示条的组件，children 是解构出来的（{ children }）：并排的 aside 带透明度，够不着提示条，不算
    ('S229', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return (\n    <svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>\n  );\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '    <div className="page-container">', '    <div className="page-container fill-[#67c23a]">'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<DraftHint />')], None, None, 等价),  # 对照（口径：调用处上头的元素不查）：页面自己那一层的 page-container 带 fill-[#67c23a]，字在 DraftHint 里用 SVG 画
    ('S230', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs hue-rotate">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 hue-rotate（Tailwind 4 里没有不带数字的写法）
    ('S231', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" fill="#67c23a"><g><DraftHint /></g></svg>')], None, None, K_COL),  # 包着字的两层：svg 带 fill、里面的 g 包着 DraftHint
    ('S232', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fillOpacity="0.5"><DraftHint /></g></svg>')], None, None, K_DIM),  # g 带 fillOpacity（驼峰写法）包着 DraftHint
    ('S233', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g stroke-opacity={0.4}><DraftHint /></g></svg>')], None, None, K_DIM),  # g 带 stroke-opacity={0.4}（花括号数字）包着 DraftHint
    ('S234', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="currentColor"><DraftHint /></g></svg>')], None, None, 等价),  # 对照：g 带 fill=currentColor 包着 DraftHint
    ('S235', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g opacity="1"><DraftHint /></g></svg>')], None, None, 等价),  # 对照：g 带 opacity=1 包着 DraftHint
    ('S236', [(SUBMIT, 'function BidSubmitInner() {', 'function Glyph() {\n  return <path d="M0 0h10v10z" />;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#67c23a"><Glyph /></g></svg>')], None, None, 等价),  # 对照：g 带 fill，里面是画图标的组件（path，不是字）
    ('S237', [(SUBMIT, 'function BidSubmitInner() {', 'function renderHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#67c23a">{renderHint()}</g></svg>')], None, None, K_COL),  # g 带 fill，里面是调本文件函数画出来的字（{renderHint()}）
    ('S238', [(SUBMIT, 'function BidSubmitInner() {', 'const HINT_EL = <text fontSize="12">提示</text>;\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#67c23a">{HINT_EL}</g></svg>')], None, None, K_COL),  # g 带 fill，里面是放着 text 的常量（{HINT_EL}）
    ('S239', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\ng { fill: #67c23a; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g><DraftHint /></g></svg>')], None, None, K_COL),  # 样式表里按标签选的 g { fill }，g 里面是 DraftHint 画的字
    ('S240', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (BIDS, APPEND, '\n.dim-g { fill-opacity: 0.5; }\n'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g className="dim-g"><DraftHint /></g></svg>')], None, None, K_DIMRULE),  # g 带的类在样式表里设了 fill-opacity，里面是 DraftHint 画的字
    ('S241', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g className="fill-[#67c23a]"><DraftHint /></g></svg>')], None, None, K_COL),  # g 带的类设了 fill，里面是 DraftHint 画的字（走完按引用处外面带着的报，只报一遍）
    ('S242', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteG({ onDone }: { onDone?: () => React.ReactNode }) {\n  return <g>{onDone?.()}</g>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#67c23a"><NoteG onDone={() => <text fontSize="12">提示</text>} /></g></svg>')], None, None, K_COL),  # g 带 fill，里面是本文件组件 NoteG、它的 onDone 是渲染属性（定义里当值用了），字在 onDone 里画
    ('S243', [(SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [svgX, setSvgX] = useState<React.ReactNode>(null);'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#67c23a" onClick={() => setSvgX(<text fontSize="12">提示</text>)}><path d="M0 0h10v10z" /></g></svg>')], None, None, 等价),  # 对照：g 带 fill，里面只有 path；字只写在它的事件处理里（点了以后才渲染）
    ('S244', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapG() {\n  return <g><TextC /></g>;\n}\nfunction TextC() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" fill="#67c23a"><WrapG /></svg>')], None, None, K_COL),  # svg 带 fill，里面是 WrapG、WrapG 的定义里再用到画字的 TextC（一层套一层）
    ('S245', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapDim() {\n  return <g fillOpacity="0.5"><TextD /></g>;\n}\nfunction TextD() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><WrapDim /></svg>')], None, None, K_DIM),  # svg 里用到 WrapDim，WrapDim 的定义里 g 带 fillOpacity、里面是画字的 TextD（定义里那一层自己不在 svg 里）
    ('S246', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapDim() {\n  return <g fillOpacity="0.5"><TextD /></g>;\n}\nfunction TextD() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div><WrapDim /></div>')], None, None, 等价),  # 对照：同一个 WrapDim 用在 svg 外面（div 里），它定义里的 g 带 fillOpacity 管不到什么
    ('S247', [(SUBMIT, 'function BidSubmitInner() {', 'function Outer() {\n  return <InnerT />;\n}\nfunction InnerT() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" fill="#67c23a"><Outer /></svg>')], None, None, K_COL),  # svg 带 fill，里面是 Outer、Outer 用到 InnerT、InnerT 画字
    ('S248', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div fill="#67c23a"><DraftHint /></div>')], None, None, 等价),  # 对照：div 带 fill 属性包着 DraftHint（不在 svg 里，fill 不是它的展示属性）
    ('S249', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" fill="#67c23a" />')], None, None, 等价),  # 对照：自闭合的 svg 带 fill 属性（里面没有东西）
    ('S250', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteQuiet extends React.Component<{ onDone?: () => React.ReactNode > {\n  constructor(props: { onDone?: () => React.ReactNode ) {\n    super(props);\n  }\n  render() {\n    return <button type="button" onClick={this.props.onDone}>点</button>;\n  }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteQuiet onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # 对照：类组件有构造器（constructor(props)、super(props)），这个属性只在自己的事件处理里用
    ('S251', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteValues extends React.Component<{ onDone?: () => React.ReactNode > {\n  constructor(props: { onDone?: () => React.ReactNode ) {\n    super(props);\n    void Object.values(props);\n  }\n  render() {\n    return <button type="button" onClick={this.props.onDone}>点</button>;\n  }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteValues onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # 构造器里把整个 props 交出去（Object.values(props)）
    ('S252', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteMember extends React.Component<{ onDone?: () => React.ReactNode ; title?: string }> {\n  constructor(props: { onDone?: () => React.ReactNode ; title?: string }) {\n    super(props);\n    this.state = { title: props.title };\n  }\n  render() {\n    return <button type="button" onClick={this.props.onDone}>点</button>;\n  }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteMember onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # 对照：构造器里只取 props 的一项（props.title）
    ('S253', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteNested extends React.Component<{ onDone?: () => React.ReactNode ; box?: { title?: string } }> {\n  constructor(props: { onDone?: () => React.ReactNode ; box?: { title?: string } }) {\n    super(props);\n    const { box: { title, ...rest } } = props;\n    void rest;\n  }\n  render() {\n    return <button type="button" onClick={this.props.onDone}>点</button>;\n  }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteNested onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # 构造器里嵌套着从 props 解构、内层留着余项
    ('S254', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-animation: fade 1s ease; }\n')], None, None, K_DIMRULE),  # 样式表：根节点规则里 -webkit-animation
    ('S255', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-mask: linear-gradient(to right, black, transparent); }\n')], None, None, K_DIMRULE),  # 样式表：根节点规则里 -webkit-mask（简写）
    ('S256', [(BIDS, APPEND, '\n.b-alert-body { -webkit-mask-image: linear-gradient(to right, black, transparent); }\n')], None, None, K_DIMRULE),  # 样式表：正文容器规则里 -webkit-mask-image
    ('S257', [(BIDS, APPEND, '\n.b-alert--readable { animation: fade 1s ease; animation-name: none; }\n')], None, None, 等价),  # 对照：样式表里 animation: fade 1s 在前、animation-name: none 在后（后写的赢）
    ('S258', [(BIDS, APPEND, '\n.b-alert--readable { animation-name: none !important; animation: fade 1s ease; }\n')], None, None, 等价),  # 对照：animation-name: none 带 !important、animation: fade 在后（带 !important 的赢）
    ('S259', [(BIDS, APPEND, '\n.b-alert--readable { mask-image: none; mask: linear-gradient(to right, black, transparent); }\n')], None, None, K_DIMRULE),  # 样式表：mask-image: none 在前、mask 简写在后
    ('S260', [(BIDS, APPEND, '\n.b-alert--readable { mask: none; mask-image: linear-gradient(to right, black, transparent); }\n')], None, None, K_DIMRULE),  # 样式表：mask: none 在前、mask-image 在后（后写的赢，是渐变）
    ('S261', [(BIDS, APPEND, '\n.b-alert--readable { mask: linear-gradient(to right, black, transparent); mask: none; }\n')], None, None, 等价),  # 对照：样式表里 mask 简写在后、写成 none（后写的 none 赢）
    ('S262', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-filter: blur(2px); }\n')], None, None, K_DIMRULE),  # 样式表：-webkit-filter: blur(2px)
    ('S263', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-filter: blur(2px); filter: none; }\n')], None, None, 等价),  # 对照：样式表里 -webkit-filter: blur(2px) 在前、filter: none 在后
    ('S264', [(BIDS, APPEND, '\n.b-alert--readable { filter: none; -webkit-filter: blur(2px); }\n')], None, None, K_DIMRULE),  # 样式表：filter: none 在前、-webkit-filter: blur(2px) 在后
    ('S265', [(BIDS, APPEND, '\n.b-alert--readable { animation: none !important; animation-name: fade; }\n')], None, None, 等价),  # 样式表：animation: none !important 在前、animation: fade 在后
    ('S266', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-animation:fade_1s]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [-webkit-animation:fade_1s]
    ('S267', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-animation-name:fade]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [-webkit-animation-name:fade]
    ('S268', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[inherit]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：animate-[inherit]
    ('S269', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[fade_1s_ease-in-out]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # animate-[fade_1s_ease-in-out]
    ('S270', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[3s_linear_infinite_alternate_slidein]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # animate-[3s_linear_infinite_alternate_slidein]
    ('S271', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[none_1s]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # animate-[none_1s]（名字是 none、带时长 1s：不等于没设，按口径算）
    ('S272', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-mask:none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：[-webkit-mask:none]
    ('S273', [(SUBMIT, 'function BidSubmitInner() {', 'function StepChain({ onDone }: { onDone?: (n: number) => void }) {\n  const deep = (n: number) => {\n    onDone?.(n);\n  };\n  const top = (n: number) => {\n    deep(n);\n  };\n  return <div className="step-chain"><button type="button" className="backup-btn" onClick={() => top(1)}>第一步</button></div>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const [stepTip, setStepTip] = useState<any>(null);'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <StepChain onDone={() => setStepTip(<em className="text-foreground/60">已到第一步</em>)} />')], None, None, 等价),  # 对照：事件处理链里被调的那个定义写在前面（deep 在前、top 在后，按钮调 top、top 调 deep、deep 用 onDone）
    ('S274', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text filter="blur(2px)" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # text 上写 filter=blur(2px)
    ('S275', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text filter="grayscale(1)" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # text 上写 filter=grayscale(1)
    ('S276', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text filter="none" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：text 上写 filter=none
    ('S277', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text filter="drop-shadow(0 1px 1px #000)" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：text 上写 filter=drop-shadow(…)（只加投影）
    ('S278', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text filter={blurVar} fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_UNK),  # text 上写的 filter 取不到值（{blurVar}）
    ('S279', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text mask="url(#fade)" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # text 上写 mask=url(#fade)
    ('S280', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text mask="none" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, 等价),  # 对照：text 上写 mask=none
    ('S281', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g filter="blur(2px)"><DraftHint /></g></svg>')], None, None, K_DIM),  # g 上写 filter=blur(2px)，里面是 DraftHint 画的字
    ('S282', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g mask="url(#fade)"><DraftHint /></g></svg>')], None, None, K_DIM),  # g 上写 mask=url(#fade)，里面是 DraftHint 画的字
    ('S283', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><path filter="blur(2px)" d="M0 0h10v10z" /></svg>')], None, None, 等价),  # 对照：path 上写 filter=blur(2px)（不是字）
    ('S284', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：方括号属性 [filter:none]
    ('S285', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:initial]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：方括号属性 [filter:initial]
    ('S286', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:blur(2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 方括号属性 [filter:blur(2px)]
    ('S287', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteBind extends React.Component<{ onDone?: () => React.ReactNode }> {\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    this.handleClick = this.handleClick.bind(this);\n  }\n  handleClick() { this.props.onDone?.(); }\n  render() { return <button type="button" onClick={this.handleClick}>点</button>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBind onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # R1 类组件：构造器里 bind（this.handleClick = this.handleClick.bind(this)），方法里用这个属性，只在 onClick 上交给它
    ('S288', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteArrow extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private handleClick?: () => void;\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    this.handleClick = () => { this.props.onDone?.(); };\n  }\n  render() { return <button type="button" onClick={this.handleClick}>点</button>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteArrow onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # R2 类组件：构造器里给属性赋一个箭头函数（this.handleClick = () => …），只在 onClick 上交给它
    ('S289', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteField extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private handleClick = () => { this.props.onDone?.(); };\n  render() { return <button type="button" onClick={this.handleClick}>点</button>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteField onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # R3 类组件：类属性写成箭头函数（handleClick = () => …），只在 onClick 上交给它
    ('S290', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteBoth extends React.Component<{ onDone?: () => React.ReactNode }> {\n  handleClick() { return this.props.onDone?.(); }\n  render() { return <span>{this.handleClick()}<button type="button" onClick={this.handleClick}>点</button></span>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBoth onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R4 类组件：同一个方法既在渲染的路上调（{this.handleClick()}）、又交给 onClick
    ('S291', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteFn({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const bound = go.bind(null);\n  return <button type="button" onClick={bound}>点</button>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteFn onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # R5 函数组件：const go = () => …；const bound = go.bind(null)；只在 onClick 上交给 bound
    ('S292', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteFn2({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  return <span>{go()}<button type="button" onClick={go}>点</button></span>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteFn2 onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R6 函数组件：const go = () => …；onClick={go}、又在渲染的路上调 {go()}
    ('S293', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteBindBoth extends React.Component<{ onDone?: () => React.ReactNode }> {\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    this.handleClick = this.handleClick.bind(this);\n  }\n  handleClick() { return this.props.onDone?.(); }\n  render() { return <span>{this.handleClick()}<button type="button" onClick={this.handleClick}>点</button></span>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBindBoth onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R7 类组件：构造器里 bind 回自己，方法又交给 onClick、又在渲染的路上调（{this.handleClick()}）
    ('S294', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteBindMount extends React.Component<{ onDone?: () => React.ReactNode }> {\n  handleClick() { this.props.onDone?.(); }\n  componentDidMount() { this.handleClick = this.handleClick.bind(this); }\n  render() { return <button type="button" onClick={this.handleClick}>点</button>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBindMount onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # R8 类组件：在 componentDidMount 里 bind 回自己，只在 onClick 上交给它
    ('S295', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteAlias2({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const g = go;\n  const b = g.bind(this);\n  return <button type="button" onClick={b}>点</button>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAlias2 onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # R9 函数组件：换两次名字（const g = go；const b = g.bind(this)），只在 onClick 上交给 b
    ('S296', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteAliasBoth({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const g = go;\n  return <span>{g()}<button type="button" onClick={g}>点</button></span>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAliasBoth onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R10 函数组件：换了名字以后在渲染的路上调（const g = go；{g()}、onClick={g}）
    ('S297', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteBindCall({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  return <span>{go.bind(this)()}<button type="button" onClick={go}>点</button></span>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBindCall onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R11 函数组件：绑定副本当场调（{go.bind(this)()}、onClick={go}）
    ('S298', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteCompare({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  return <span>{go === undefined}<button type="button" onClick={go}>点</button></span>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCompare onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R12 函数组件：比较运算的左边是用到（{go === undefined}、onClick={go}）
    ('S299', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteBindInline extends React.Component<{ onDone?: () => React.ReactNode }> {\n  handleClick() { this.props.onDone?.(); }\n  render() { return <button type="button" onClick={this.handleClick.bind(this)}>点</button>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBindInline onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # R13 类组件：把方法直接绑在 onClick 上（onClick={this.handleClick.bind(this)}）
    ('S300', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteBindOther extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private aa?: () => void;\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    this.aa = this.bb.bind(this);\n  }\n  bb() { this.props.onDone?.(); }\n  render() { return <button type="button" onClick={this.aa}>点</button>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBindOther onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R14 类组件：构造器里把方法绑到另一个属性上（this.aa = this.bb.bind(this)），aa 交给 onClick——认不清 aa 后来在哪儿用，照旧报
    ('S301', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteBindArg extends React.Component<{ onDone?: () => React.ReactNode }> {\n  handleClick() { this.props.onDone?.(); }\n  render() { const h = setup(this.handleClick.bind(this)); return <button type="button" onClick={h}>点</button>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBindArg onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R15 类组件：绑定副本当参数传出去（setup(this.handleClick.bind(this))），传回来的交给 onClick——照旧报
    ('S302', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteArrowBoth extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private handleClick?: () => React.ReactNode;\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    this.handleClick = () => this.props.onDone?.();\n  }\n  render() { return <span>{this.handleClick()}<button type="button" onClick={this.handleClick}>点</button></span>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteArrowBoth onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R16 类组件：构造器里赋一个箭头函数，又在渲染的路上调（{this.handleClick()}）
    ('S303', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteChain extends React.Component<{ onDone?: () => React.ReactNode }> {\n  handleClick() { this.helper(); }\n  helper() { return this.props.onDone?.(); }\n  render() { return <button type="button" onClick={this.handleClick}>点</button>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteChain onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # R17 类组件：方法只被别的事件处理方法调（handleClick 调 this.helper，helper 用这个属性）
    ('S304', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapDim() {\n  return <g fillOpacity="0.5"><TextD /></g>;\n}\nfunction TextD() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <div><WrapDim /></div>\n                    <svg width="260" height="16"><WrapDim /></svg>')], None, None, K_DIM),  # X1 同一个 WrapDim 用两处：先 div 里、后 svg 里（定义里的 g 带 fillOpacity）
    ('S305', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapDim() {\n  return <g fillOpacity="0.5"><TextD /></g>;\n}\nfunction TextD() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <svg width="260" height="16"><WrapDim /></svg>\n                    <div><WrapDim /></div>')], None, None, K_DIM),  # X2 同一个 WrapDim 用两处：先 svg 里、后 div 里
    ('S306', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapG() {\n  return <g fill="#67c23a"><TextC /></g>;\n}\nfunction TextC() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <div><WrapG /></div>\n                    <svg width="260" height="16"><WrapG /></svg>')], None, None, K_COL),  # X3 同一个 WrapG 用两处：先 div 里、后 svg 里（定义里的 g 带 fill）
    ('S307', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapG() {\n  return <g fill="#67c23a"><TextC /></g>;\n}\nfunction TextC() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <svg width="260" height="16"><WrapG /></svg>\n                    <div><WrapG /></div>')], None, None, K_COL),  # X4 同一个 WrapG 用两处：先 svg 里、后 div 里
    ('S308', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapF() {\n  return <g filter="blur(1px)"><TextF /></g>;\n}\nfunction TextF() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <div><WrapF /></div>\n                    <svg width="260" height="16"><WrapF /></svg>')], None, None, K_DIM),  # X5 同一个 WrapF 用两处：先 div 里、后 svg 里（定义里的 g 带 filter 属性）
    ('S309', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapDim() {\n  return <g fillOpacity="0.5"><TextD /></g>;\n}\nfunction TextD() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <div><WrapDim /></div>\n                    <div><WrapDim /></div>')], None, None, 等价),  # X6 对照：同一个 WrapDim 用两处，两处都在 svg 外面（div 里）——定义里那一层管不到什么
    ('S310', [(SUBMIT, 'function BidSubmitInner() {', 'function WrapG() {\n  return <g fill="#67c23a"><TextC /></g>;\n}\nfunction TextC() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <div><WrapG /></div>\n                    <div><WrapG /></div>')], None, None, 等价),  # X7 对照：同一个 WrapG 用两处，两处都在 svg 外面（div 里）
    ('S311', [(SUBMIT, 'function BidSubmitInner() {', 'function OuterW() {\n  return <WrapDim />;\n}\nfunction WrapDim() {\n  return <g fillOpacity="0.5"><TextD /></g>;\n}\nfunction TextD() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <div><OuterW /></div>\n                    <svg width="260" height="16"><OuterW /></svg>')], None, None, K_DIM),  # X8 OuterW 用到 WrapDim：OuterW 先在 div 里、后在 svg 里用到（隔了一层）
    ('S312', [(SUBMIT, 'function BidSubmitInner() {', 'function OuterW() {\n  return <WrapDim />;\n}\nfunction WrapDim() {\n  return <g fillOpacity="0.5"><TextD /></g>;\n}\nfunction TextD() {\n  return <text fontSize="12">提示</text>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <div><OuterW /></div>\n                    <div><OuterW /></div>')], None, None, 等价),  # X9 对照：OuterW 两处都在 svg 外面
    ('S313', [(BIDS, APPEND, '\n.b-alert--readable { filter: none !important; filter: blur(2px); }\n')], None, None, 等价),  # 样式表：filter: none 带 !important 在前、filter: blur(2px) 在后（带 !important 的赢）
    ('S314', [(BIDS, APPEND, '\n.b-alert--readable { filter: blur(2px) !important; filter: none; }\n')], None, None, K_DIMRULE),  # 样式表：filter: blur(2px) 带 !important 在前、filter: none 在后（带 !important 的赢）
    ('S315', [(BIDS, APPEND, '\n.b-alert--readable { mask: none !important; mask-image: linear-gradient(to right, black, transparent); }\n')], None, None, 等价),  # 样式表：mask: none 带 !important 在前、mask-image 渐变在后（带 !important 的赢）
    ('S316', [(BIDS, APPEND, '\n.b-alert--readable { mask: linear-gradient(to right, black, transparent) !important; mask-image: none; }\n')], None, None, K_DIMRULE),  # 样式表：mask 渐变带 !important 在前、mask-image: none 在后（带 !important 的赢）
    ('S317', [(BIDS, APPEND, '\n.b-alert--readable { animation: none !important; animation: fade 1s !important; }\n')], None, None, K_DIMRULE),  # 样式表：animation: none 带 !important、animation: fade 1s 带 !important 在后（都带时后写的赢）
    ('S318', [(BIDS, APPEND, '\n.b-alert--readable { animation: fade 1s !important; animation: none !important; }\n')], None, None, 等价),  # 样式表：animation: fade 1s 带 !important、animation: none 带 !important 在后（都带时后写的赢）
    ('S319', [(BIDS, APPEND, '\n.b-alert--readable { animation: none !IMPORTANT; animation: fade 1s; }\n')], None, None, 等价),  # 样式表：animation: none 带 !IMPORTANT（大写）在前、animation: fade 在后
    ('S320', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-animation-name: none; -webkit-animation: fade 1s; }\n')], None, None, K_DIMRULE),  # 样式表：-webkit-animation-name: none 在前、-webkit-animation 简写在后（后写的赢）
    ('S321', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-animation: fade 1s; -webkit-animation: none; }\n')], None, None, 等价),  # 样式表：-webkit-animation 简写在后写成 none（后写的 none 赢）
    ('S322', [(BIDS, APPEND, '\n.b-alert--readable { animation-name: none; -webkit-animation: fade 1s; }\n')], None, None, K_DIMRULE),  # 样式表：animation-name: none 在前、-webkit-animation: fade 在后（带前缀和不带的一起比先后）
    ('S323', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-mask-image: none; mask: linear-gradient(to right, black, transparent); }\n')], None, None, K_DIMRULE),  # 样式表：-webkit-mask-image: none 在前、mask 简写渐变在后（带前缀和不带的一起比先后）
    ('S324', [(BIDS, APPEND, '\n.b-alert--readable { filter: none; filter: blur(0); }\n')], None, None, 等价),  # 样式表：filter: none 在前、blur(0) 在后（等于没变的）
    ('S325', [(BIDS, APPEND, '\n.b-alert--readable { filter: blur(2px); filter: none; }\n')], None, None, 等价),  # 样式表：同一个规则里 filter 写了两遍、后一遍 none
    ('S326', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[none!important]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 工具类 animate-[none!important]
    ('S327', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[fade_1s!important]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 animate-[fade_1s!important]
    ('S328', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[fade]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 animate-[fade]
    ('S329', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteBoundRender({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const bound = go.bind(this);\n  return <span>{bound()}<button type="button" onClick={bound}>点</button></span>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBoundRender onDone={() => <em className="text-foreground/60">无数据</em> />}')], None, None, K_COL),  # 绑定副本在渲染的路上调（const bound = go.bind(this)；{bound()}、onClick={bound}）
    ('S330', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteAlias3({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const view = () => { const b = g.bind(this); return b(); };\n  const g = go;\n  return <span>{view()}</span>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAlias3 onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # 别名套别名、里层的别名写在前面（view 里 const b = g.bind(this)，g 在 view 后面才换的名）——要算到不再增加为止
    ('S331', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteAliasAttr({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const g = go;\n  return <span title={g()}>字</span>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAliasAttr onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # 换了名字以后放进别的属性里（title={g()}）——渲染的路上用到
    ('S332', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteAliasParens({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const g = (go as () => void);\n  return <button type="button" onClick={g}>点</button>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAliasParens onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # 换名字时经括号和 as（const g = (go as () => void)），只在 onClick 上交给 g
    ('S333', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteBindLet({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  let bound: () => void;\n  bound = go.bind(this);\n  return <button type="button" onClick={bound}>点</button>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBindLet onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # 绑定副本赋给一个已经声明的变量（let bound; bound = go.bind(this)）——认不清，照旧报
    ('S334', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteAliasUnused({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const g = go;\n  return <button type="button" onClick={go}>点</button>;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAliasUnused onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, 等价),  # 对照：换了名字可是没人用那个名字（const g = go，没用到 g）
    ('S335', [(SUBMIT, '  const [showRecovery, setShowRecovery] = useState(false);', '  const [showRecovery, setShowRecovery] = useState(false);\n  const WrapH = () => <g onClick={() => setShowRecovery(<text fontSize="12">提示</text>)}><path d="M0 0h10v10z" /></g>;'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <svg width="260" height="16" fill="#67c23a"><WrapH /></svg>')], None, None, 等价),  # 对照：svg 带 fill，里面是本文件组件 WrapH，WrapH 的定义里画字的组件只写在它的事件处理属性里（点了以后才渲染）
    ('S336', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\nconst Alias = DraftHint;\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <svg width="260" height="16"><g fill="#67c23a"><Alias /></g></svg>')], None, None, K_COL),  # g 带 fill，里面是画字的组件经一个常量转一手（const Alias = DraftHint；<g fill><Alias /></g>）
    ('S337', [(SUBMIT, 'function BidSubmitInner() {', 'function DraftHint() {\n  return <text fontSize="12">提示</text>;\n}\nfunction Alias() {\n  return <DraftHint />;\n}\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <svg width="260" height="16"><g fill="#67c23a"><Alias /></g></svg>')], None, None, K_COL),  # g 带 fill，里面是画字的组件经一个函数转一手（function Alias() { return <DraftHint />; }）
    ('S338', [(SUBMIT, 'function BidSubmitInner() {', 'function Glyph() {\n  return <path d="M0 0h10v10z" />;\n}\nconst Alias = Glyph;\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <svg width="260" height="16"><g fill="#67c23a"><Alias /></g></svg>')], None, None, 等价),  # 对照：g 带 fill，里面是经一个常量转一手的画图标的组件（const Alias = Glyph）
    ('S339', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-filter:blur(2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [-webkit-filter:blur(2px)]（第三位评审者第五轮的建议 1）
    ('S340', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-filter:opacity(0.5)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [-webkit-filter:opacity(0.5)]
    ('S341', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-Webkit-Filter:blur(2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [-Webkit-Filter:blur(2px)]（带前缀的属性名大小写不分）
    ('S342', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-FILTER:grayscale(1)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [-webkit-FILTER:grayscale(1)]
    ('S343', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-filter:none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 [-webkit-filter:none]
    ('S344', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-filter:drop-shadow(0_1px_2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 [-webkit-filter:drop-shadow(0_1px_2px)]（只加投影）
    ('S345', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:none!important]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 [filter:none!important]
    ('S346', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:blur(2px)!important]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [filter:blur(2px)!important]
    ('S347', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-filter:blur(0)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 [-webkit-filter:blur(0)]
    ('S348', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-WEBKIT-mask-image:linear-gradient(to_right,black,transparent)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [-WEBKIT-mask-image:linear-gradient(…)]（带前缀的属性名大小写不分）
    ('S349', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-Webkit-Animation-Name:fade]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [-Webkit-Animation-Name:fade]
    ('S350', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-WEBKIT-animation:none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 [-WEBKIT-animation:none]
    ('S351', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-Webkit-Mask:none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 [-Webkit-Mask:none]
    ('S352', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:BLUR(2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [filter:BLUR(2px)]（函数名写大了）
    ('S353', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [FILTER:blur(2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # 工具类 [FILTER:blur(2px)]（不带前缀的属性名写大了，Tailwind 不生成样式——按口径照样认，多报）
    ('S354', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-opacity:0.5]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # 对照：工具类 [-webkit-opacity:0.5]（-webkit-opacity 不是真的样式属性，Tailwind 生成的这条不生效；用例只认 opacity）
    ('S355', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g className="fill-[#67c23a]"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, K_COL),  # 字写在自己的 JSX 里面的 g 带 fill-[#67c23a] 工具类
    ('S356', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g className="[fill-opacity:0.5]"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, K_DIM),  # 字写在自己的 JSX 里面的 g 带 [fill-opacity:0.5]
    ('S357', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g className="stroke-[#333]"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, K_COL),  # 字写在自己的 JSX 里面的 g 带 stroke-[#333] 工具类
    ('S358', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g className="fill-current"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, 等价),  # 对照：字写在自己的 JSX 里面的 g 带 fill-current（跟着外面用的）
    ('S359', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g className="opacity-50"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, K_DIM),  # 字写在自己的 JSX 里面的 g 带 opacity-50
    ('S360', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteAliasSplit({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const g = go;\n  return <span>{g()}<button type="button" onClick={go}>点</button></span>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAliasSplit onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R18 函数组件：换了名字以后在渲染的路上调、原名只交给事件处理（const g = go；{g()}、onClick={go}）
    ('S361', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteBoundSplit({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const bound = go.bind(this);\n  return <span>{bound()}<button type="button" onClick={go}>点</button></span>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBoundSplit onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R19 函数组件：绑定副本在渲染的路上调、原名只交给事件处理（const bound = go.bind(this)；{bound()}、onClick={go}）
    ('S362', [(SUBMIT, 'function BidSubmitInner() {', 'class NoteBindOtherSplit extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private aa?: () => void;\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    this.aa = this.bb.bind(this);\n  }\n  bb() { this.props.onDone?.(); }\n  render() { return <span><button type="button" onClick={this.aa}>甲</button><button type="button" onClick={this.bb}>乙</button></span>; }\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBindOtherSplit onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R20 类组件：构造器里把方法绑到另一个属性上，原方法另交给 onClick（this.aa = this.bb.bind(this)；onClick={this.bb}）——认不清 aa 后来在哪儿用，照旧报
    ('S363', [(SUBMIT, 'function BidSubmitInner() {', 'function NoteAlias3Split({ onDone }: { onDone?: () => React.ReactNode }) {\n  const go = () => { onDone?.(); };\n  const view = () => { const b = g.bind(this); return b(); };\n  const g = go;\n  return <span>{view()}<button type="button" onClick={go}>点</button></span>;\n}\n\n\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAlias3Split onDone={() => <em className="text-foreground/60">无数据</em>} />')], None, None, K_COL),  # R21 函数组件：别名套别名、里层的别名写在前面，原名只交给事件处理（view 里 const b = g.bind(this)；const g = go；{view()}、onClick={go}）
    ('S364', [(BIDS, APPEND, '\n.b-alert--readable { animation: fade 1s ease; animation-name: none !important; }\n')], None, None, 等价),  # 样式表对照：animation: fade 1s 在前、animation-name: none !important 在后（带 !important 的压过不带的）
    ('S365', [(BIDS, APPEND, '\n.b-alert--readable { animation: fade 1s ease !important; animation-name: none !important; }\n')], None, None, 等价),  # 样式表对照：两条都带 !important（animation: fade 1s !important 在前、animation-name: none !important 在后），后写的赢
    ('S366', [(BIDS, APPEND, '\n.b-alert--readable { animation-name: none !important; animation: fade 1s ease !important; }\n')], None, None, K_DIMRULE),  # 样式表：两条都带 !important（animation-name: none !important 在前、animation: fade 1s !important 在后），后写的赢，是 fade
    ('S367', [(BIDS, APPEND, '\n.b-alert--readable { filter: blur(0em); }\n')], None, None, 等价),  # 样式表对照：filter: blur(0em)——参数是 0 的，单位认不出也算没变
    ('S368', [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-ico { opacity: .5; }')], None, None, 等价),  # 样式表：只淡图标的规则（.b-alert-ico { opacity: .5 }）不拦——图标不是字
    ('S369', [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-body .b-alert-ico { opacity: .5; }')], None, None, 等价),  # 样式表：只淡图标的规则、选择器前面写着正文容器（.b-alert-body .b-alert-ico { opacity: .5 }）不拦
    ('S370', [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert .b-alert-ico { opacity: .5; }')], None, None, 等价),  # 样式表：只淡图标的规则、选择器前面写着提示条根节点（.b-alert .b-alert-ico { opacity: .5 }）不拦
    ('S371', [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-ico { filter: blur(2px); }')], None, None, 等价),  # 样式表：只糊图标的规则（.b-alert-ico { filter: blur(2px) }）不拦
    ('S372', [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-ico.ico-x { opacity: .5; }')], None, None, 等价),  # 样式表：图标的类和别的类写在一起（.b-alert-ico.ico-x { opacity: .5 }）——还是只淡图标，不拦
    ('S373', [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-title { opacity: .5; }')], None, None, K_DIMRULE),  # 样式表：短标题的类设透明度（.b-alert-title { opacity: .5 }）——短标题是字，拦
    ('S374', [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-body .b-alert-title { opacity: .5; }')], None, None, K_DIMRULE),  # 样式表：短标题的类设透明度、选择器前面写着正文容器（.b-alert-body .b-alert-title { opacity: .5 }）——拦
    ('S375', [(BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-ico span { opacity: .5; }')], None, None, K_DIMRULE),  # 样式表：给图标里面的 span 设透明度（.b-alert-ico span { opacity: .5 }）——拦
    ('S376', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><svg width="15" height="15"><text fontSize="10">字</text></svg></span>'), (BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-ico { opacity: .5; }')], None, None, K_DIMRULE),  # 图标里面换成 SVG 画的字、样式表只给图标的类设透明度（.b-alert-ico { opacity: .5 }）——字跟着图标变淡，拦
    ('S377', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><svg width="15" height="15"><text fontSize="10">字</text></svg></span>'), (BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.b-alert-ico { filter: blur(2px); }')], None, None, K_DIMRULE),  # 图标里面换成 SVG 画的字、样式表给图标的类设模糊（.b-alert-ico { filter: blur(2px) }）——字跟着变糊，拦
    ('S378', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico">字</span>')], None, None, K_HAND),  # 图标那个位置放了字（<span className="b-alert-ico">字</span>）——拦（字跟着图标用色调色）
    ('S379', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico ico-x"><Icon size={15} strokeWidth={2} /></span>'), (BIDS, '.b-alert--readable { color: var(--foreground); }', '.b-alert--readable { color: var(--foreground); }\n.ico-x { opacity: .5; }')], None, None, K_DIMRULE),  # 图标上另有别的类、样式表给那个类设透明度（.ico-x { opacity: .5 }）——认不出那个位置画的是什么，照拦
    ('S380', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><LocalSvgIcon /></span>'), (SUBMIT, APPEND, '\nfunction LocalSvgIcon() {\n  const d = "M0 0h1v1z";\n  return <svg viewBox="0 0 1 1" onClick={() => console.log("x")}><path d={d} /></svg>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: .5; }\n')], None, None, 等价),  # 自闭合本文件组件返回纯SVG图标+淡图标（对照，应过）
    ('S381', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><WrappedIcon /></span>'), (SUBMIT, APPEND, '\nconst MyInfo = Info;\nfunction WrappedIcon() {\n  return <MyInfo size={15} />;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: .5; }\n')], None, None, 等价),  # 自闭合本文件组件包装导入图标+淡图标（对照，应过）
    ('S382', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><FragSvgIcon /></span>'), (SUBMIT, APPEND, '\nconst FragSvgIcon = () => <><svg viewBox="0 0 1 1"><path d="M0 0" /></svg></>;\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: .5; }\n')], None, None, 等价),  # 自闭合本文件组件空片包SVG图标+淡图标（对照，应过）
    ('S383', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><EmptyIcon /></span>'), (SUBMIT, APPEND, '\nconst EmptyIcon = () => null;\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: .5; }\n')], None, None, 等价),  # 自闭合本文件组件返回null+淡图标（对照，应过）
    ('S384', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoStr /></span>'), (SUBMIT, APPEND, '\nconst IcoStr = () => "提示";\n')], None, None, K_HAND),  # 自闭合本文件组件直接返回字符串字面量
    ('S385', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoMemo /></span>'), (SUBMIT, APPEND, '\nconst IcoMemo = React.memo(() => <span>提示</span>);\n')], None, None, K_HAND),  # 自闭合本文件组件经memo包着渲染字
    ('S386', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoMF /></span>'), (SUBMIT, APPEND, '\nconst IcoMF = React.memo(React.forwardRef<HTMLSpanElement>((_, ref) => <span ref={ref}>提示</span>));\n')], None, None, K_HAND),  # 自闭合本文件组件经memo(forwardRef)两层包着渲染字
    ('S387', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoCls /></span>'), (SUBMIT, APPEND, '\nclass IcoCls extends React.Component { render() { return <span>提示</span>; } }\n')], None, None, K_HAND),  # 自闭合本文件类组件render返回字
    ('S388', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoOuter /></span>'), (SUBMIT, APPEND, '\nconst IcoInner = () => <span>提示</span>;\nfunction IcoOuter() { return <IcoInner />; }\n')], None, None, K_HAND),  # 自闭合本文件组件套另一自闭合组件返回字
    ('S389', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoCond ok /></span>'), (SUBMIT, APPEND, '\nfunction IcoCond({ ok }: { ok?: boolean }) { return ok ? <span>提示</span> : <svg><path d="M0 0" /></svg>; }\n')], None, None, K_HAND),  # 自闭合本文件组件三元分支之一返回字
    ('S390', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><UI.Txt /></span>'), (SUBMIT, APPEND, '\nconst UI = { Txt: () => <span>提示</span> };\n')], None, None, K_HAND),  # 自闭合对象属性组件<UI.Txt />渲染字
    ('S391', [(SUBMIT, 'const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;', 'const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? IcoTxt : Info;'), (SUBMIT, APPEND, '\nfunction IcoTxt() { return <span>提示</span>; }\n')], None, None, K_HAND),  # 图标三元里的某一支换成渲染字的本文件组件
    ('S392', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico" dangerouslySetInnerHTML={{ __html: "提示" }} />')], None, None, K_HAND),  # 自闭合图标元素经dangerouslySetInnerHTML放字
    ('S393', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><span children="提示" /></span>')], None, None, K_HAND),  # 图标内自闭合span经children属性放字
    ('S394', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoParam text="提示" /></span>'), (SUBMIT, APPEND, '\nfunction IcoParam({ text }: { text: string }) { return text; }\n')], None, None, K_HAND),  # 自闭合本文件组件返回参数字
    ('S395', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoLoop /></span>'), (SUBMIT, APPEND, '\nfunction IcoLoop() { return <IcoLoop />; }\n')], None, None, 等价),  # 自闭合本文件递归组件只画自身不死循环（对照，应过）
    ('S396', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoCallSvg /></span>'), (SUBMIT, APPEND, '\nconst makeSvg = () => <svg viewBox="0 0 1 1"><path d="M0 0" /></svg>;\nfunction IcoCallSvg() { return makeSvg(); }\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: .5; }\n')], None, None, 等价),  # 自闭合本文件组件return调本文件纯SVG函数（对照，应过）
    ('S397', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoMemoSvg /></span>'), (SUBMIT, APPEND, '\nfunction IcoMemoSvg() { return useMemo(() => <svg viewBox="0 0 1 1"><path d="M0 0" /></svg>, []); }\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: .5; }\n')], None, None, 等价),  # 自闭合本文件组件return用useMemo返回纯SVG（对照，应过）
    # ── RD：第三位评审者第四轮续审的 28 个样本（对着第七版）。处置：
    #    必改 1（svg、g 用展示属性给本文件组件画的字上色、调透明度）、必改 2（类组件构造器参数上的解构余项）、
    #    建议 1（-webkit-mask-image、-webkit-animation 不认）、建议 2（animation 长写在前、简写在后）、建议 3（animate-[none] 误报）——第八版起照评审者的期望；
    #    复核用的对照照旧 ──
    ('RD01', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteBox onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteBox({ onDone }: { onDone?: () => React.ReactNode }) {\n  const h3 = () => { onDone?.(); };\n  const h2 = () => { h3(); };\n  const h1 = () => { h2(); };\n  return <button type="button" onClick={h1}>更多</button>;\n}\n')], None, None, 等价),  # B1-三层函数链只当事件处理
    ('RD02', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCls onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteCls extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private deep() { this.props.onDone?.(); }\n  private mid() { this.deep(); }\n  render() { return <button type="button" onClick={this.mid}>更多</button>; }\n}\n')], None, None, 等价),  # B1b-类方法两层链
    ('RD03', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <SlotBox onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction SlotBox({ onDone }: { onDone?: () => React.ReactNode }) {\n  const note = () => jsx("span", { className: "opacity-60" }, "x");\n  const other = () => { const note = () => <b>好</b>; return note(); };\n  return <div>{other()}<button type="button" onClick={note}>点</button></div>;\n}\n')], None, None, K_UNK),  # B1c-同名函数一边事件处理一边渲染（口径）
    ('RD04', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteRest onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteRest(props: { onDone?: () => React.ReactNode; title?: string }) {\n  let rest: Record<string, unknown> = {};\n  ({ ...rest } = props);\n  return <span>{String(rest["onDone"] !== undefined)}</span>;\n}\n')], None, None, K_COL),  # B2-赋值解构的余项从 props 上来
    ('RD05', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCtor onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteCtor extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private rest: Record<string, unknown> = {};\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    const { title, ...rest } = props;\n    this.rest = rest;\n  }\n  render() { return <span>{String(this.rest["onDone"] !== undefined)}</span>; }\n}\n')], None, None, K_COL),  # B2b-类组件构造器里解构余项
    ('RD06', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text className="[fill-opacity:50%]" fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # B4a-方括号 fill-opacity 百分数
    ('RD07', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="b-paint">{["a"].map((k) => <DraftHint key={k} />)}</span>'), (SUBMIT, APPEND, '\nfunction DraftHint() { return <svg width="80" height="16"><text fontSize="12">提示</text></svg>; }\n'), (BIDS, APPEND, '\n.b-paint { fill: #8a8a8a; }')], None, None, K_COL),  # B4e-map 回调里的引用外面带 b-paint
    ('RD08', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></g></svg>')], None, None, K_COL),  # B14b-对照-g fill 直接包 text
    ('RD09', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a"><DraftHint2 /></g></svg>'), (SUBMIT, APPEND, '\nfunction DraftHint2() { return <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>; }\n')], None, None, K_COL),  # B14-g fill 属性包组件画的字
    ('RD10', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" opacity="0.5"><DraftHint3 /></svg>'), (SUBMIT, APPEND, '\nfunction DraftHint3() { return <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>; }\n')], None, None, K_DIM),  # B15-svg opacity 属性包组件画的字
    ('RD11', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><tspan fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</tspan></svg>'), (BIDS, APPEND, '\ntspan { fill: #8a8a8a; }')], None, None, K_COL),  # A7-tspan 裸标签规则
    ('RD12', [(SUBMIT, '{showRecovery && (\n                <BAlert', '{showRecovery && (\n                <div className="shell-faint"><BAlert'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                  </div>\n                </BAlert>\n              )}', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                  </div>\n                </BAlert>\n                </div>\n              )}'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text></svg>'), (BIDS, APPEND, '\n.shell-faint { fill-opacity: 0.5; }')], None, None, K_DIMOUTER),  # B5-外层样式表 fill-opacity 加 SVG 字
    ('RD13', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs filter-none">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # B6a-filter-none 对照
    ('RD14', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # B6b-animate-[none]
    ('RD15', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs opacity-(--o)">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # B7-opacity 变量写法
    ('RD16', [(BIDS, APPEND, '\n.b-alert--readable { -webkit-mask-image: linear-gradient(to right, black, transparent); }')], None, None, K_DIMRULE),  # B8a--webkit-mask-image 在根节点
    ('RD17', [(BIDS, APPEND, '\n.b-alert--readable { animation-name: none; animation: fade 1s ease; }')], None, None, K_DIMRULE),  # B8b-animation-name none 后又写 animation
    ('RD18', [(BIDS, APPEND, '\n.b-alert--readable { animation: fade 1s ease; }')], None, None, K_DIMRULE),  # B8b-ctl-对照只有 animation 简写
    ('RD19', [(BIDS, APPEND, '\n@media (min-width: 640px) {\n  .b-alert--readable { opacity: 0.5; }\n}\n')], None, None, K_DIMRULE),  # B9-media 里的 root opacity
    ('RD20', [(SUBMIT, '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;', '  const Icon = type === "error" ? CircleX : type === "warning" ? TriangleAlert : type === "success" ? CircleCheck : Info;\n  const decorate = () => { className += " opacity-60"; };')], None, None, K_DIM),  # C1-嵌套函数里给组件参数 +=
    ('RD21', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><text fontSize="12" stroke-opacity={0.4}>草稿仅含报价等文字信息，标书文件需重新选择</text></svg>')], None, None, K_DIM),  # C2-stroke-opacity 花括号数字
    ('RD22', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCfg onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteCfg({ onDone }: { onDone?: () => React.ReactNode }) {\n  const cfg = { onDone: 1 };\n  return <button type="button" onClick={() => void cfg}>点</button>;\n}\n')], None, None, 等价),  # C3-对象属性名同名不算用
    ('RD23', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCtor2 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteCtor2 extends React.Component<{ onDone?: () => React.ReactNode; [k: string]: unknown }> {\n  constructor({ onDone, ...rest }: { onDone?: () => React.ReactNode; [k: string]: unknown }) {\n    super({ onDone });\n    void rest;\n  }\n  render() { return <span>占位</span>; }\n}\n')], None, None, K_COL),  # C4-构造器参数上解构余项
    ('RD24', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCtor3 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteCtor3 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  render() { const { title, ...rest } = this.props; return <span>{String(rest["onDone"] !== undefined)}</span>; }\n}\n')], None, None, K_COL),  # C5-render 里 this.props 余项（对照）
    ('RD25', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCtor4 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteCtor4 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private rest: Record<string, unknown> = {};\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    const { title, ...rest } = this.props;\n    this.rest = rest;\n  }\n  render() { return <span>{String(this.rest["onDone"] !== undefined)}</span>; }\n}\n')], None, None, K_COL),  # C5b-构造器里 this.props 余项（对照）
    ('RD26', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-mask-image:linear-gradient(to_right,black,transparent)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # C6--webkit-mask-image 工具类
    ('RD27', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [animation:none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # C7-方括号 animation none（对照）
    ('RD28', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCtor5 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteCtor5 extends React.Component<{ onDone?: () => React.ReactNode; [k: string]: unknown }> {\n  constructor({ onDone, ...rest }: { onDone?: () => React.ReactNode; [k: string]: unknown }) {\n    super({} as { onDone?: () => React.ReactNode });\n    void rest;\n  }\n  render() { return <span>占位</span>; }\n}\n')], None, None, K_COL),  # C4b-构造器参数解构余项（隔离）
    # ── RE：第三位评审者第五轮续审的 22 个样本（对着第八版的头一稿）。必改 0 条；建议 1（工具类 [-webkit-filter:blur(2px)] 不认）——第八版起照评审者的期望；
    #    其余是复核上一轮五条处置的（数组下标、对象属性、展开渲染、类组件画的字被 g 的 fill 包着；同一个组件用三处的两种次序；构造器的两种余项；
    #    animation 带 !important 的两个方向；纯 animate-[none]；类方法三层链；filter 属性的两个函数；svg 本身的 mask 属性；递归、互引成环）和两条口径的运行证实
    #    （同名不画字的引用被误连、解构换名字不算换名字——都是多报，维持） ──
    ('RE01', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a">{HINT_STEPS[0]}</g></svg>'), (SUBMIT, APPEND, '\nconst HINT_STEPS: Array<React.ReactNode> = [<text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>, <b>占</b>];\n')], None, None, K_COL),  # A1-数组下标渲染的字被 g 的 fill 包着
    ('RE02', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a">{HINT_NOTES.short}</g></svg>'), (SUBMIT, APPEND, '\nconst HINT_NOTES = { short: <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text> };\n')], None, None, K_COL),  # A2-对象属性渲染的字被 g 的 fill 包着
    ('RE03', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<div><WrapT /></div><svg width="80" height="20"><WrapT /></svg><div><WrapT /></div>'), (SUBMIT, APPEND, '\nfunction TextE() { return <text fontSize="12">提示</text>; }\nfunction WrapT() { return <g fillOpacity="0.5"><TextE /></g>; }\n')], None, None, K_DIM),  # A3-同一组件用三处 div-svg-div
    ('RE04', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a">{...HINT_ARR}</g></svg>'), (SUBMIT, APPEND, '\nconst HINT_ARR: Array<React.ReactNode> = [<text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>, ""];\n')], None, None, K_UNK),  # B2-展开渲染的字被 g 的 fill 包着
    ('RE05', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCtor5 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteCtor5 extends React.Component<{ onDone?: () => React.ReactNode; [k: string]: unknown }> {\n  constructor({ onDone, ...rest }: { onDone?: () => React.ReactNode; [k: string]: unknown }) {\n    super({} as { onDone?: () => React.ReactNode });\n    void rest;\n  }\n  render() { return <span>占位</span>; }\n}\n')], None, None, K_COL),  # A4-构造器参数上解构余项
    ('RE06', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteCtor6 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteCtor6 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private rest: Record<string, unknown> = {};\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    const { title, ...rest } = props;\n    this.rest = rest;\n  }\n  render() { return <span>{String(this.rest["onDone"] !== undefined)}</span>; }\n}\n')], None, None, K_COL),  # A5-构造器里 = props 的余项
    ('RE07', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-filter:blur(2px)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # A6--webkit-filter 任意值工具类
    ('RE08', [(BIDS, APPEND, '\n.b-alert--readable { animation: fade 1s !important; animation: none; }\n')], None, None, K_DIMRULE),  # A7-animation 带 important 在前 none 在后
    ('RE09', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs animate-[none]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # A8-纯 animate-[none]
    ('RE10', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteChain onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteChain extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private c() { this.props.onDone?.(); }\n  private b() { this.c(); }\n  private a() { this.b(); }\n  render() { return <button type="button" onClick={this.a}>更多</button>; }\n}\n')], None, None, 等价),  # A9-类方法三层链
    ('RE11', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteAlias onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nconst noteActs = { go: function () { return null as unknown as { onDone?: () => React.ReactNode }; } };\nfunction NoteAlias(props: { onDone?: () => React.ReactNode }) {\n  const { onDone } = props;\n  const acts = { fire: () => { onDone?.(); } };\n  const { fire: f } = acts;\n  return <button type="button" onClick={f as unknown as () => void}>点</button>;\n}\n')], None, None, K_COL),  # B13-解构换名字交给 onClick
    ('RE12', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g filter="blur(2px) grayscale(1)"><DraftHintA /></g></svg>'), (SUBMIT, APPEND, '\nfunction DraftHintA() { return <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>; }\n')], None, None, K_DIM),  # A11-filter 属性两个函数
    ('RE13', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g filter="none"><DraftHintB /></g></svg>'), (SUBMIT, APPEND, '\nfunction DraftHintB() { return <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>; }\n')], None, None, 等价),  # A12-filter none 属性对照
    ('RE14', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16" mask="url(#m)"><DraftHintC /></svg>'), (SUBMIT, APPEND, '\nfunction DraftHintC() { return <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>; }\n')], None, None, K_DIM),  # B6-svg 本身 mask 属性包组件画的字
    ('RE15', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a">{box3.short}</g></svg>'), (SUBMIT, APPEND, '\nfunction short() { return <text fontSize="12">x</text>; }\nconst box3 = { short: 3 };\n')], None, None, K_COL),  # B3-同名不画字的引用被误连
    ('RE16', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="80" height="20"><WrapU /></svg><div className="fill-[#8a8a8a]"><WrapU /></div><svg width="80" height="20"><WrapU /></svg>'), (SUBMIT, APPEND, '\nfunction TextU() { return <text fontSize="12">提示</text>; }\nfunction WrapU() { return <g fillOpacity="0.5"><TextU /></g>; }\n')], None, None, K_COL),  # C1-三处次序 svg-div-svg
    ('RE17', [(BIDS, APPEND, '\n.b-alert--readable { animation: none; animation: fade 1s !important; }\n')], None, None, K_DIMRULE),  # C2-none 在前 fade-important 在后
    ('RE18', [(SUBMIT, 'function BidSubmitInner() {', 'function HintOuter() {\n  const hintEl = useMemo(() => <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>, []);\n  return <svg width="260" height="16"><g fill="#8a8a8a">{hintEl}</g></svg>;\n}\nfunction BidSubmitInner() {'), (SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<HintOuter />')], None, None, K_COL),  # C3b-useMemo 字直接放（占位防误）
    ('RE19', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a"><ClassHint /></g></svg>'), (SUBMIT, APPEND, '\nclass ClassHint extends React.Component {\n  render() { return <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text>; }\n}\n')], None, None, K_COL),  # C9-类组件画的字被 g 的 fill 包着
    ('RE20', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-mask-image:linear-gradient(to_right,black,transparent)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # C4--webkit-mask-image 任意值工具类
    ('RE21', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a"><RecHint /></g></svg>'), (SUBMIT, APPEND, '\nfunction RecHint(): React.ReactNode {\n  return Math.random() < 0.5 ? <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text> : <RecHint />;\n}\n')], None, None, K_COL),  # D1-递归组件自引用防环
    ('RE22', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<svg width="260" height="16"><g fill="#8a8a8a"><CycA /></g></svg>'), (SUBMIT, APPEND, '\nfunction CycA(): React.ReactNode { return Math.random() < 0.5 ? <text fontSize="12">草稿仅含报价等文字信息，标书文件需重新选择</text> : <CycB />; }\nfunction CycB(): React.ReactNode { return <CycA />; }\n')], None, None, K_COL),  # D2-两个组件互相引用防环
    # ── RF：第三位评审者第六轮（小范围复核）的 15 个样本（对着第八版的第二稿）。必改 0 条、建议 0 条；样本是第五轮以后三处改动的正反例
    #    （带前缀的方括号属性名大小写不分、[filter:…] 带 !important 的；换名字的几层别名、经函数包一道的、let 后赋值的、绑定副本外包 as 的、别名放进对象再交的——
    #    认不清的都多报；别名和别的变量同名的不误报）和两条口径的运行证实 ──
    ('RF01', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-Webkit-Mask-Image:linear-gradient(to_right,black,transparent)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # B1-前缀大小写混合的 mask-image 长写
    ('RF02', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-filter:blur(2px)_grayscale(1)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # B2-带前缀 filter 多函数下划线空格
    ('RF03', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-filter:none!important]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # B3-带前缀 filter none important 对照
    ('RF04', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:blur(0)!important]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # B4-filter blur 0 important 对照
    ('RF05', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [MASK:url(#f)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # B5-不带前缀属性名写大 MASK
    ('RF06', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [-webkit-mask:url(#f)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, K_DIM),  # B6-带前缀 mask url
    ('RF07', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs [filter:Blur(0)]">草稿仅含报价等文字信息，标书文件需重新选择</span>')], None, None, 等价),  # B7-函数名混合大小写 blur 0 对照
    ('RF08', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteA3 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteA3(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const a1 = go;\n  const a2 = a1;\n  const a3 = a2;\n  return <button type="button" onClick={a3}>点</button>;\n}\n')], None, None, 等价),  # C1-别名套三层
    ('RF09', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteA4 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction wrapFn<T>(fn: T): T { return fn; }\nfunction NoteA4(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const g = wrapFn(go);\n  return <button type="button" onClick={g}>点</button>;\n}\n')], None, None, K_COL),  # C2-经函数包一道换名
    ('RF10', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteA5 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteA5(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const h = go;\n  return <button type="button" onClick={h}>点</button>;\n}\nfunction SiblingA5() {\n  const h = "就是一段文字";\n  return <i>{h}</i>;\n}\n')], None, None, 等价),  # C3-别名和别的变量同名
    ('RF11', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteA6 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteA6(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  let g: (() => void) | undefined;\n  g = go;\n  return <button type="button" onClick={g as () => void}>点</button>;\n}\n')], None, None, K_COL),  # C4-let 后赋值的换名
    ('RF12', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteA7 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteA7(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const g = (go.bind(null) as () => void);\n  return <button type="button" onClick={g}>点</button>;\n}\n')], None, None, K_COL),  # C5-绑定副本包 as
    ('RF13', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteA8 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteA8(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const acts = { go };\n  const { go: f } = acts;\n  return <button type="button" onClick={f}>点</button>;\n}\n')], None, None, K_COL),  # C6-解构换名回归
    ('RF14', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteA9 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteA9(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const g = go!;\n  return <button type="button" onClick={g}>点</button>;\n}\n')], None, None, 等价),  # C7-别名经 NonNull 断言
    ('RF15', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteB1 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteB1(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const g = go;\n  const acts = { h: g };\n  return <button type="button" onClick={acts.h}>点</button>;\n}\n')], None, None, K_COL),  # C8-别名放进对象再交出去
    # ── RG：第三位评审者第七轮（小范围复核）的 19 个样本（对着第八版的定稿）。必改 0 条、建议 0 条；样本是自查时删掉的两处「多余的判断」
    #    （类组件 readsProp 里 whole 的初值不再放 this.props；取绑定副本那一处「当场就调了的」不再单独认）和配双变异体时补的四个的正反例：
    #    构造器参数不叫 props、this.props 经括号／下标／整个展开、当场调的几种样子（括号包着、new、结果交给变量、.call 接力、只在 onClick 里调）；
    #    别名套三层、别名再取绑定副本、类方法换名（不带 bind 的多报、带 bind 的认得）、类字段箭头函数绑到别的属性、static 方法、别名被内层同名变量遮蔽；
    #    一处都没用到的函数、只在自己里面递归的函数（按口径当读，多报） ──
    ('RG01', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteP1 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteP1 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private rest: Record<string, unknown> = {};\n  constructor(p: { onDone?: () => React.ReactNode }) {\n    super(p);\n    const { title, ...rest } = this.props;\n    this.rest = rest;\n  }\n  render() { return <span>{String(this.rest["onDone"] !== undefined)}</span>; }\n}\n')], None, None, K_COL),  # A1-构造器参数不叫 props、this.props 余项
    ('RG02', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteP2 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteP2(props: { onDone?: () => React.ReactNode }) {\n  const { title, ...rest } = (this.props as { onDone?: () => React.ReactNode; [k: string]: unknown });\n  return <span>{String(rest["onDone"] !== undefined)}</span>;\n}\n')], None, None, K_COL),  # A2-this.props 经括号解构余项
    ('RG03', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteP3 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteP3(props: { onDone?: () => React.ReactNode }) {\n  const bag = [this.props];\n  return <span>{String(bag.length)}</span>;\n}\n')], None, None, K_COL),  # A3-函数组件里 this.props 整个交出去
    ('RG04', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteB4 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteB4(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  return <span>{String((go.bind(null) as () => number)())}<button type="button" onClick={go}>点</button></span>;\n}\n')], None, None, K_COL),  # A4-括号包着的当场调在渲染路上
    ('RG05', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteB5 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteB5(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  void new (go.bind(null) as new () => void)();\n  return <button type="button" onClick={go}>点</button>;\n}\n')], None, None, K_COL),  # A5-new 出来的当场调在渲染路上
    ('RG06', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteB6 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteB6(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const r = go.bind(null)();\n  return <span>{String(r)}<button type="button" onClick={go}>点</button></span>;\n}\n')], None, None, K_COL),  # A6-当场调的结果交给变量
    ('RG07', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteC1 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteC1(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const a1 = go;\n  const a2 = a1;\n  return <span>{String(a2 !== undefined)}<button type="button" onClick={go}>点</button></span>;\n}\n')], None, None, K_COL),  # B1-三层别名、原名只交 onClick
    ('RG08', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteC2 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteC2(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const g = go;\n  const bg = g.bind(null);\n  return <span>{String(bg !== undefined)}<button type="button" onClick={go}>点</button></span>;\n}\n')], None, None, K_COL),  # B2-别名再取绑定副本、原名只交 onClick
    ('RG09', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteC3 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteC3 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private c() { this.props.onDone?.(); }\n  private b() { this.c(); }\n  private a() { this.b(); }\n  render() {\n    const m = this.a;\n    return <button type="button" onClick={m as () => void}>点</button>;\n  }\n}\n')], None, None, K_COL),  # B3a-类方法换名不带 bind
    ('RG10', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteC4 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteC4 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private c() { this.props.onDone?.(); }\n  private b() { this.c(); }\n  private a() { this.b(); }\n  render() {\n    const m = this.a.bind(this);\n    return <button type="button" onClick={m}>点</button>;\n  }\n}\n')], None, None, 等价),  # B3b-类方法换名带 bind
    ('RG11', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteC5 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteC5 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private handleClick = () => { this.props.onDone?.(); };\n  private h: (() => void) | undefined;\n  constructor(props: { onDone?: () => React.ReactNode }) {\n    super(props);\n    this.h = this.handleClick.bind(this);\n  }\n  render() { return <button type="button" onClick={this.h}>点</button>; }\n}\n')], None, None, K_COL),  # B4-类字段箭头函数绑到别的属性
    ('RG12', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteC6 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteC6 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  private static helper(p: { onDone?: () => React.ReactNode }) { p.onDone?.(); }\n  render() {\n    return <button type="button" onClick={() => { NoteC6.helper(this.props as { onDone?: () => React.ReactNode }); }}>点</button>;\n  }\n}\n')], None, None, 等价),  # B5-static 方法只在事件处理里调
    ('RG13', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteD1 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteD1(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  return <button type="button" onClick={() => { void go.bind(null)(); }}>点</button>;\n}\n')], None, None, 等价),  # A7-当场调只发生在 onClick 箭头里
    ('RG14', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteD2 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteD2(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  void go.bind(null).call(null);\n  return <button type="button" onClick={go}>点</button>;\n}\n')], None, None, K_COL),  # A8-call 接力的当场调在渲染路上
    ('RG15', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteD3 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteD3 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  render() {\n    const h = this.props["onDone"];\n    return <span>{String(h !== undefined)}</span>;\n  }\n}\n')], None, None, K_COL),  # A9-类组件 this.props 下标取值
    ('RG16', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteD4 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nclass NoteD4 extends React.Component<{ onDone?: () => React.ReactNode }> {\n  render() {\n    return <span {...(this.props as Record<string, unknown>)}>比一比</span>;\n  }\n}\n')], None, None, K_UNK),  # A10-this.props 整个展开进元素
    ('RG17', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteE1 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteE1(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  return <span>{String(go === undefined)}</span>;\n}\n')], None, None, K_COL),  # C1-一处都没用到的函数
    ('RG18', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteE2 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteE2(props: { onDone?: () => React.ReactNode }) {\n  function walk(n: number) { if (n > 0) { walk(n - 1); } else { props.onDone?.(); } }\n  return <span>字</span>;\n}\n')], None, None, K_COL),  # C2-只在自己里面递归的函数
    ('RG19', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <NoteF1 onDone={() => <em className="text-foreground/60">无数据</em>} />'), (SUBMIT, APPEND, '\nfunction NoteF1(props: { onDone?: () => React.ReactNode }) {\n  const go = () => { props.onDone?.(); };\n  const g = go;\n  const inner = () => { const g = 123; return g; };\n  return <span>{String(inner())}<button type="button" onClick={go}>点</button></span>;\n}\n')], None, None, K_COL),  # B6-别名被内层同名变量遮蔽
    # ── RH：第三位评审者第八轮（小范围复核）的 24 个样本（对着第八版定稿修订稿 v8i）。必改 1 条（B1/B1f/B13/B29：图标位置放自闭合本文件组件或 children 属性漏网）——
    #    v8j 修完照评审者期望挂；建议 1 条（B4/B5/B27：.b-alert-ico > svg、.b-alert-ico path、.b-alert-ico .text-xs 存量多报）按口径明确保留多报（只免选择器最后一段落在
    #    .b-alert-ico 上的那一条，免开兄弟选择器 .b-alert-ico + div 与 SVG 字口子），此处登记为 K_DIMRULE；其余 17 个对照与正例照旧 ──
    ('RH01', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoTxt /></span>'), (SUBMIT, APPEND, '\nfunction IcoTxt() {\n  return <span>提示</span>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # B1-图标位置经自闭合组件放字+淡图标
    ('RH02', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoTxt /></span>'), (SUBMIT, APPEND, '\nfunction IcoTxt() {\n  return <span>提示</span>;\n}\n')], None, None, K_HAND),  # B13-图标位置经自闭合组件放字、不加规则
    ('RH03', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico">{ICOEL}</span>'), (SUBMIT, APPEND, '\nconst ICOEL = <span>提示</span>;\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # B25-图标位置经常量放字+淡图标
    ('RH04', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoTxt></IcoTxt></span>'), (SUBMIT, APPEND, '\nfunction IcoTxt() {\n  return <span>提示</span>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # B26-图标位置经非自闭合组件放字+淡图标
    ('RH05', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoSvg /></span>'), (SUBMIT, APPEND, '\nfunction IcoSvg() {\n  return <svg><text>字</text></svg>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_DIMRULE),  # B2-图标位置经自闭合组件放SVG字+淡图标
    ('RH06', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<svg className="b-alert-ico"><text>字</text></svg>'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # B3-svg直接带图标的类+淡它
    ('RH07', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <em className="b-alert-ico">注</em>'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # B28-别的元素带图标的类包着字
    ('RH08', [(BIDS, APPEND, '\n.b-alert-ico > svg { opacity: 0.5; }\n')], None, None, K_DIMRULE),  # B4-只淡图标里面的svg（按口径保留多报）
    ('RH09', [(BIDS, APPEND, '\n.b-alert-ico path { opacity: 0.5; }\n')], None, None, K_DIMRULE),  # B5-只淡图标里面的path（按口径保留多报）
    ('RH10', [(BIDS, APPEND, '\n.b-alert-ico .text-xs { opacity: 0.5; }\n')], None, None, K_DIMRULE),  # B27-淡图标里面的text-xs（不存在）（按口径保留多报）
    ('RH11', [(BIDS, APPEND, '\n@media (min-width: 1px) {\n  .b-alert-ico { opacity: 0.5; }\n}\n')], None, None, 等价),  # B6-媒体查询里的只淡图标
    ('RH12', [(BIDS, APPEND, '\n@layer utilities {\n  .b-alert-ico { opacity: 0.5; }\n}\n')], None, None, 等价),  # B7-分层里的只淡图标
    ('RH13', [(BIDS, APPEND, '\n.b-alert-ico, .text-xs { opacity: 0.5; }\n')], None, None, K_DIMRULE),  # B8-逗号并列带着text-xs
    ('RH14', [(BIDS, APPEND, '\n.b-alert-body :is(.b-alert-ico) { opacity: 0.5; }\n')], None, None, 等价),  # B9-is包着的只淡图标
    ('RH15', [(BIDS, APPEND, '\n:is(.b-alert-ico, .text-xs) { opacity: 0.5; }\n')], None, None, K_DIMRULE),  # B10-is里带着text-xs
    ('RH16', [(BIDS, APPEND, '\n.b-alert-ico:hover { opacity: 0.5; }\n')], None, None, 等价),  # B11-hover只淡图标
    ('RH17', [(BIDS, APPEND, '\n.b-alert-ico::before { opacity: 0.5; }\n')], None, None, 等价),  # B12-伪元素只淡图标
    ('RH18', [(BIDS, APPEND, '\n.b-alert-ico { mask-image: linear-gradient(to right, transparent, black); }\n')], None, None, 等价),  # B17a-mask只糊图标
    ('RH19', [(BIDS, APPEND, '\n@keyframes icofade { from { opacity: 0.2; } to { opacity: 0.6; } }\n.b-alert-ico { animation: icofade 1s infinite; }\n')], None, None, 等价),  # B17b-animation只闪图标
    ('RH20', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoTxt /></span>'), (SUBMIT, APPEND, '\nfunction IcoTxt() {\n  return <span>提示</span>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { filter: blur(2px); }\n')], None, None, K_HAND),  # B1f-自闭合组件放字+糊图标
    ('RH21', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><><svg viewBox="0 0 16 16"><path d="M1 1" /></svg></></span>'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # B14-空片包svg、淡图标
    ('RH22', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><>提示</></span>')], None, None, K_HAND),  # B15-空片包字、不加规则
    ('RH23', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico">{renderIco()}</span>'), (SUBMIT, APPEND, '\nfunction renderIco() {\n  return <span>提示</span>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # B16-图标位置放函数调用、淡图标
    ('RH24', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico" children="提示" />'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # B29-children属性放字+淡图标
    # ── RI：第三位评审者第九轮（小范围复核）的 27 个样本（对着 v8j）。必改 1 条（A15 return String(p.n)、A16 类组件 this.t() 返回字）——
    #    v8k 修完照评审者期望挂，且 classMemberOf 让 A16b（this.t() 只画 svg）仍保持过；建议 0 条；其余 24 个正反例与口径对照照旧 ──
    ('RI01', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoTxt /></span>'), (SUBMIT, APPEND, '\nfunction IcoTxt() {\n  return <span>提示</span>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # R-B1-自闭合组件放字+淡图标
    ('RI02', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoTxt /></span>'), (SUBMIT, APPEND, '\nfunction IcoTxt() {\n  return <span>提示</span>;\n}\n')], None, None, K_HAND),  # R-B13-自闭合组件放字、无规则
    ('RI03', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoTxt /></span>'), (SUBMIT, APPEND, '\nfunction IcoTxt() {\n  return <span>提示</span>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { filter: blur(2px); }\n')], None, None, K_HAND),  # R-B1f-自闭合组件放字+糊图标
    ('RI04', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico" children="提示" />'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # R-B29-children属性放字+淡图标
    ('RI05', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoTxt /></span>'), (SUBMIT, APPEND, '\nconst { IcoTxt } = { IcoTxt: () => <span>提示</span> };\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A1-解构出来的组件渲染字
    ('RI06', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoArr /></span>'), (SUBMIT, APPEND, '\nconst TXT = <span>提示</span>;\nconst ARR = [TXT];\nfunction IcoArr() {\n  return ARR[0];\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A2-数组按数字下标取字
    ('RI07', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoX /></span>'), (SUBMIT, APPEND, '\nconst IcoX = function () {\n  return <span>提示</span>;\n};\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A3-函数表达式赋值的组件
    ('RI08', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoUM /></span>'), (SUBMIT, APPEND, '\nfunction IcoUM() {\n  const el = React.useMemo(() => <span>提示</span>, []);\n  return el;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A4-useMemo返回字
    ('RI09', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoCB /></span>'), (SUBMIT, APPEND, '\nconst getEl = React.useCallback(() => <span>提示</span>, []);\nfunction IcoCB() {\n  return getEl();\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A5-useCallback取字
    ('RI10', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoMulti /></span>'), (SUBMIT, APPEND, '\nfunction IcoMulti(p: { x?: boolean }) {\n  if (p.x) {\n    return <span>甲</span>;\n  }\n  return <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A6-多个return其一为字
    ('RI11', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoNs /></span>'), (SUBMIT, APPEND, '\nfunction IcoNs(p: { t?: string }) {\n  return p.t ?? <span>提示</span>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A7-空值合并出字
    ('RI12', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><A2 /></span>'), (SUBMIT, APPEND, '\nconst A1 = () => <span>提示</span>;\nconst A2 = A1;\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A8-别名链指向渲染字的组件
    ('RI13', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoDyn k="txt" /></span>'), (SUBMIT, APPEND, '\nconst PICK = { txt: () => <span>提示</span> };\nfunction IcoDyn(p: { k: string }) {\n  const C = PICK[p.k];\n  return <C />;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_UNK),  # A9-动态键对象映射内联箭头渲染字
    ('RI14', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoNum n={3} /></span>'), (SUBMIT, APPEND, '\nfunction IcoNum(p: { n: number }) {\n  return String(p.n);\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A15-return调String渲染字
    ('RI15', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoSvgVar /></span>'), (SUBMIT, APPEND, '\nfunction IcoSvgVar() {\n  const label = "提示";\n  return <svg viewBox="0 0 16 16" aria-label={label}><path d="M1 1" /></svg>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # F1-svg组件里有字符串变量
    ('RI16', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoSvgEv /></span>'), (SUBMIT, APPEND, '\nfunction IcoSvgEv() {\n  return <svg viewBox="0 0 16 16" onClick={() => { const s = "字"; void s; }}><path d="M1 1" /></svg>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # F2-svg组件事件处理里有字
    ('RI17', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoT /></span>'), (SUBMIT, APPEND, '\nfunction IcoT(p: { a?: boolean }) {\n  return p.a ? <Icon /> : <Upload />;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # F3-三元两支都是导入图标
    ('RI18', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoAlias /></span>'), (SUBMIT, APPEND, '\nconst MyIcon = Icon;\nfunction IcoAlias() {\n  return <MyIcon />;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # F4-别名指向导入图标
    ('RI19', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoMap2 k="a" /></span>'), (SUBMIT, APPEND, '\nconst ICONS2 = { a: Icon, b: Upload };\nfunction IcoMap2(p: { k: string }) {\n  const C = ICONS2[p.k];\n  return <C />;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_UNK),  # F5-对象映射动态键全导入图标
    ('RI20', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoA n={2} /></span>'), (SUBMIT, APPEND, '\nfunction IcoA(p: { n: number }) {\n  return p.n > 0 ? <IcoB n={p.n - 1} /> : <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>;\n}\nfunction IcoB(p: { n: number }) {\n  return <IcoA n={p.n} />;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # F6-互递归只画svg
    ('RI21', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoFwd /></span>'), (SUBMIT, APPEND, '\nconst IcoFwd = React.forwardRef(() => <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>);\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # F8-forwardRef包svg
    ('RI22', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoN /></span>'), (SUBMIT, APPEND, '\nfunction IcoN(p: { a?: boolean }) {\n  return p.a ? null : <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # F9-三元null与svg
    ('RI23', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoLit /></span>'), (SUBMIT, APPEND, '\nconst PICK = { txt: () => <span>提示</span> };\nfunction IcoLit() {\n  const C = PICK["txt"];\n  return <C />;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A9b-字面键取内联箭头渲染字
    ('RI24', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoLit2 /></span>'), (SUBMIT, APPEND, '\nconst ICONS3 = { a: Icon };\nfunction IcoLit2() {\n  const C = ICONS3["a"];\n  return <C />;\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # F5b-字面键取导入图标
    ('RI25', [(SUBMIT, '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>', '<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>\n                    <IcoMap3 k="a" />'), (SUBMIT, APPEND, '\nconst ICONS4 = { a: Icon, b: Upload };\nfunction IcoMap3(p: { k: string }) {\n  const C = ICONS4[p.k];\n  return <C />;\n}\n')], None, None, K_UNK),  # F5c-同款映射放正文里（归属对照）
    ('RI26', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoClsT /></span>'), (SUBMIT, APPEND, '\nclass IcoClsT extends React.Component {\n  private t = () => <span>提示</span>;\n  render() {\n    return this.t();\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # A16-类组件箭头属性返回字
    ('RI27', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoClsS /></span>'), (SUBMIT, APPEND, '\nclass IcoClsS extends React.Component {\n  private t = () => <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>;\n  render() {\n    return this.t();\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # A16b-类组件箭头属性返回svg
    # ── RJ：第三位评审者第十轮（终审，小范围）的 13 个样本（对着 v8k）。必改 0 条；建议 1 条（N6 裸子类继承本文件基类的 render——class IcoSub extends IcoBase {}，
    #    用例只查类自己的成员、不看 extends，认不出；按口径处理：文件头与 iconKeeperWrapsText 注释写明，不改代码，登记为等价）；
    #    其余 12 个是第九轮两处改动的正反例：getter、类方法互调链、静态调用、render 箭头属性+this 链、外部调用传本文件字箭头、this["t"]() 下标形式（挂）；
    #    本文件函数返回 svg、useMemo 返回 svg、互调链只画 svg、自递归只画 svg、外部调用传本文件 svg 箭头（过）；N9 经 props 拿导入图标按「认不清就多报」拦 ──
    ('RJ01', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoMS /></span>'), (SUBMIT, APPEND, '\nfunction makeSvg() {\n  return <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>;\n}\nfunction IcoMS() {\n  return makeSvg();\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # N1-本文件函数返回svg不误拦
    ('RJ02', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoUM2 /></span>'), (SUBMIT, APPEND, '\nfunction IcoUM2() {\n  return React.useMemo(() => <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>, []);\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # N2-useMemo返回svg不误拦
    ('RJ03', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoGT /></span>'), (SUBMIT, APPEND, '\nclass IcoGT extends React.Component {\n  get t() {\n    return <span>提示</span>;\n  }\n  render() {\n    return this.t;\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # N3-getter返回字
    ('RJ04', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoMM /></span>'), (SUBMIT, APPEND, '\nclass IcoMM extends React.Component {\n  a() {\n    return this.b();\n  }\n  b() {\n    return <span>提示</span>;\n  }\n  render() {\n    return this.a();\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # N4-类方法互调出字
    ('RJ05', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoMS2 /></span>'), (SUBMIT, APPEND, '\nclass IcoMS2 extends React.Component {\n  a() {\n    return this.b();\n  }\n  b() {\n    return <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>;\n  }\n  render() {\n    return this.a();\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # N5-类方法互调只画svg
    ('RJ06', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoSub /></span>'), (SUBMIT, APPEND, '\nclass IcoBase extends React.Component {\n  render() {\n    return <span>提示</span>;\n  }\n}\nclass IcoSub extends IcoBase {}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # N6-继承本文件基类画字（口径内认不出）
    ('RJ07', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoST /></span>'), (SUBMIT, APPEND, '\nclass IcoST extends React.Component {\n  static t() {\n    return <span>提示</span>;\n  }\n  render() {\n    return IcoST.t();\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # N7-静态方法画字
    ('RJ08', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoRP /></span>'), (SUBMIT, APPEND, '\nclass IcoRP extends React.Component {\n  private t = () => <span>提示</span>;\n  render = () => this.t();\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # N8-render箭头属性+this链
    ('RJ09', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoPP icon={<Icon />} /></span>'), (SUBMIT, APPEND, '\nclass IcoPP extends React.Component<{ icon: React.ReactNode }> {\n  render() {\n    return this.props.icon;\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # N9-经props拿图标（口径观察）
    ('RJ10', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoRC n={2} /></span>'), (SUBMIT, APPEND, '\nclass IcoRC extends React.Component<{ n: number }> {\n  t(n: number) {\n    return n > 0 ? this.t(n - 1) : <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>;\n  }\n  render() {\n    return this.t(this.props.n);\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # N10-类里自递归只画svg
    ('RJ11', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoHC1 /></span>'), (SUBMIT, APPEND, '\nconst SVGEL = () => <svg viewBox="0 0 16 16"><path d="M1 1" /></svg>;\nfunction IcoHC1() {\n  return hoc(SVGEL);\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, 等价),  # N11-外部调用传本文件svg箭头
    ('RJ12', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoHC2 /></span>'), (SUBMIT, APPEND, '\nconst TXT = () => <span>提示</span>;\nfunction IcoHC2() {\n  return hoc(TXT);\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # N12-外部调用传本文件字箭头
    ('RJ13', [(SUBMIT, '<span className="b-alert-ico"><Icon size={15} strokeWidth={2} /></span>', '<span className="b-alert-ico"><IcoEA /></span>'), (SUBMIT, APPEND, '\nclass IcoEA extends React.Component {\n  t() {\n    return <span>提示</span>;\n  }\n  render() {\n    return this["t"]();\n  }\n}\n'), (BIDS, APPEND, '\n.b-alert-ico { opacity: 0.5; }\n')], None, None, K_HAND),  # N13-this下标调用画字
]

# ── D：双变异体——把用例里的一条断言弄瞎（改 TEST 里的原文），同时做上面一个源码改动，用例应当全过 ──
# 样式表：原文里会认错的写法、去完注释还留着的记号
T_DETECT = "  const eaten = eatenByStripper(raw, stripped);\n"
T_DETECT_OFF = "  const eaten = null;\n"
T_MARK = "  const mark = leftoverMark(stripped);\n"
T_MARK_OFF = "  const mark = null;\n"
# 样式表：切块
T_AMP = "      layers.push({ head: expand(h, layers), at: h.startsWith('@') });\n"
T_AMP_OFF = "      layers.push({ head: h, at: h.startsWith('@') });\n"
T_NESTED_AT = "      if (declarations(body).size > 0 && owner) out.push("
T_NESTED_AT_OFF = "      if (false) out.push("
T_POP = "      const closing = layers.pop();\n"
T_POP_OFF = "      const closing = layers.pop() ?? { head: '', at: false };\n"
T_EXTRA = "      assert.ok(closing, `${file} 第 ${line} 行：多一个右花括号`);\n"
T_UNCLOSED = "  assert.equal(layers.length, 0, `${file}：花括号配不上对，少 ${layers.length} 个右花括号`);\n"
T_TOP_SEMI = "    if (ch === ';') { put(ch); head = ''; continue; } // 分号以后才是下一条的选择器（嵌套写在规则里的也一样）：分号本身留在声明里\n"
T_LISTPARENS = "      listParens = /^:(is|where)$/i.test(m[1]);\n"
T_LISTPARENS_OFF = "      listParens = false;\n"
# 样式表：按规则看
T_FILL = "const effective = (r: ColorRule): string | undefined => (r.fill ?? r.color)?.replace(/!\\s*important/i, '').trim();"
T_FILL_OFF = "const effective = (r: ColorRule): string | undefined => (r.color)?.replace(/!\\s*important/i, '').trim();"
T_FOREGROUND = "    const foreground = props.get('--foreground');\n"
T_FOREGROUND_OFF = "    const foreground = undefined;\n"
T_PUSH = "    const listed = color !== undefined || fill !== undefined || foreground !== undefined;\n"
T_PUSH_OFF = "    const listed = color !== undefined;\n"
T_TS1_DEPTH = "    rules.map((r) => [r.head, effective(r), r.foreground, r.depth]),\n"
T_TS1_DEPTH_OFF = "    rules.map((r) => [r.head, effective(r), r.foreground, 0]),\n"
T_DEPTH = ".filter(([, b]) => b.depth === 0 && byComma(b.head).includes("
T_DEPTH_OFF = ".filter(([, b]) => byComma(b.head).includes("
T_BG = "    assert.ok(hasBackground(props), "
T_BG_OFF = "    assert.ok(true, "
T_BORDER = "    assert.ok(hasBorderColor(props), "
T_BORDER_OFF = "    assert.ok(true, "
# 页面
T_COND = "  if (ts.isConditionalExpression(expr)) return [...classLists(expr.whenTrue, used), ...classLists(expr.whenFalse, used)];"
T_FALSE_OFF = "  if (ts.isConditionalExpression(expr)) return classLists(expr.whenTrue, used);"
T_TRUE_OFF = "  if (ts.isConditionalExpression(expr)) return classLists(expr.whenFalse, used);"
T_HEAD_TEXT = "    let out: Array<string | null> = [expr.head.text];"
T_HEAD_TEXT_OFF = "    let out: Array<string | null> = [''];"
T_RAW = " || mentionsTagClass(node.getText(sf))) {\n"
T_RAW_OFF = ") {\n"
T_FORCED = "        assert.deepEqual(forced, [], "
T_FORCED_OFF = "        assert.deepEqual([], [], "
T_TAGSTYLE = "      assert.ok(!styled, "
T_TAGSTYLE_OFF = "      assert.ok(true, "
T_IMP_HEAD = "        if (utility.startsWith('!')) { important = true; "
T_IMP_TAIL = "        if (utility.endsWith('!')) { important = true; "
T_ELSEWHERE = "      if (isLiteralText(node) && mentionsTagClass(node.text) && !used.has(node)) elsewhere.push(lineOf(sf, node));\n"
T_LIST = "  assert.deepEqual(files, TAG_FILES, "
T_LIST_OFF = "  assert.deepEqual(files.filter((f) => TAG_FILES.includes(f)), TAG_FILES, "
# 提交页草稿恢复提示条（第十轮：顺着取值跟过去的写法）
T_CONTENT = "  assert.ok(content.length >= 1, "
T_CONTENT_OFF = "  assert.ok(true, "
T_COLORED = "      if (own.length) colored.push("
T_HAND = "      if (toned.length) handwritten.push("
# 调用处里面逐个元素查的那一行（外面几层那个循环里有一行同款的，后面跟的不是 inlineStyled）
T_INLINE = "    }\n    if (hasStyleAttribute(sf, node)) inlineStyled.push(line);\n"
# 调用处里逐个元素查的那个循环里，类名认不出时记下来的那一行（外面几层那个循环里有一行同款的，后面跟的是 forced）
T_UNKNOWN = "        unknown.push(line);\n        continue;\n      }\n      const own = textColorClasses(outcome);\n"
T_UNKNOWN_OFF = "        continue;\n      }\n      const own = textColorClasses(outcome);\n"
# 提示条组件根节点：内联样式、类名里拼进去的带 ! 的文字颜色、透明度（外面几层那两行带「外面包着的一层」字样，区分得开）
T_ROOT_INLINE = "    const line = lineOf(sf, alertRoot);\n    if (hasStyleAttribute(sf, alertRoot)) inlineStyled.push(line);\n"
T_ROOT_INLINE_OFF = "    const line = lineOf(sf, alertRoot);\n"
T_ROOT_FORCED = "      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}`);\n"
T_ROOT_FORCED_OFF = "      if (forced.length && false) colored.push(`第 ${line} 行 ${forced.join(' ')}`);\n"
T_DIM_ROOT = "      const faint = opacityClasses(outcome);\n      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}`);\n      // 拼进去的手写类"
T_DIM_ROOT_OFF = "      const faint = opacityClasses(outcome);\n      if (faint.length && false) dimmed.push(`第 ${line} 行 ${faint.join(' ')}`);\n      // 拼进去的手写类"
# 外面一层：带 ! 的、给里面的元素设颜色的；类名认不出；透明度；内联样式；类名在样式表里有管到里面的规则
T_OUTER = "textColorClasses(raw, true).length > 0 || reachesInside(raw)"
T_OUTER_OFF = "false"
T_OUTER_FORCED = "      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}（外面包着的一层）`);\n"
T_OUTER_FORCED_OFF = "      if (forced.length && false) colored.push(`第 ${line} 行 ${forced.join(' ')}（外面包着的一层）`);\n"
T_UNK_OUTER = "        unknown.push(line);\n        continue;\n      }\n      const forced = textColorClasses(outcome).filter("
T_UNK_OUTER_OFF = "        continue;\n      }\n      const forced = textColorClasses(outcome).filter("
T_OUTER_DIM = "      const faint = opacityClasses(outcome);\n      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}（外面包着的一层）`);\n"
T_OUTER_DIM_OFF = "      const faint = opacityClasses(outcome);\n"
T_OUTER_STYLE = "    if (effect !== 'none' && effect !== 'plain') colored.push("
T_OUTER_STYLE_OFF = "    if (effect === 'none' && effect === 'plain') colored.push("
T_OUTER_RULES = "    for (const r of colorRulesReaching(classes)) colored.push("
T_OUTER_RULES_OFF = "    for (const r of colorRulesReaching(new Set<string>())) colored.push("
# 外面那层是本文件组件时：包着 children 的那几层；children 不是这样直接渲染出来的（传给了别的组件、改过、没渲染）就全查
T_OUTERTREE = "        checkOuterElement(node);\n"
T_SPREAD_OUTER = "    if (outer.attributes.properties.some(ts.isJsxSpreadAttribute)) unknown.push(line);\n"
T_ENVELOPE = "      if (wrap === null) checkOuterTree(def, new Set<ts.Node>());\n      else wrap.forEach(checkOuterElement);\n"
T_ENVELOPE_OFF = "      if (wrap !== null) wrap.forEach(checkOuterElement);\n"
T_ENVELOPE_PUSH = "          out.push(up.openingElement);\n"
T_ENVELOPE_PUSH_OFF = "          void up;\n"
T_MAKERS_OUTER = "      if (ts.isCallExpression(node) && MAKERS.test(node.expression.getText(sf)) && !inHandler(node)) unknown.push(lineOf(sf, node));\n"
T_MAKERS_OUTER_OFF = "      if (false) unknown.push(lineOf(sf, node));\n"
# 提示条里面逐个元素查的那一段：标签名、展开属性、标签上写颜色、透明度
T_TAGS = "    if (host) tagsInside.add(tag);\n"
T_TAGS_OFF = "    if (false) tagsInside.add(tag);\n"
T_SPREAD_EL = "    if (node.attributes.properties.some(ts.isJsxSpreadAttribute)) unknown.push(line);\n"
T_SPREAD_EL_OFF = "    if (false) unknown.push(line);\n"
T_COLOR_ATTR = "    if (tag.toLowerCase() === 'font' || (host && attributeNamed(node, 'color'))) unknown.push(line);\n"
T_COLOR_ATTR_OFF = "    if (false) unknown.push(line);\n"
T_COLOR_ATTR_OFF = "    if (false) unknown.push(line);\n"
T_DIM_EL = "      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}`);\n      const toned = "
T_DIM_EL_OFF = "      const toned = "
T_OPACITY_RE = "    if (m[4] !== undefined ? value === '100' : OPAQUE_ARBITRARY.test(value)) continue;\n    out.push(raw);\n"
T_OPACITY_RE_OFF = "    if (m[4] !== undefined ? value === '100' : OPAQUE_ARBITRARY.test(value)) continue;\n"
T_DIM_ASSERT = "  assert.deepEqual(unique(dimmed), [], "
T_DIM_ASSERT_OFF = "  assert.deepEqual(unique(dimmed).slice(0, 0), [], "
T_COLORED_ASSERT = "  assert.deepEqual(unique(colored), [], '提示条里的文字不带自己的文字颜色，SVG"
T_COLORED_ASSERT_OFF = "  assert.deepEqual(unique(colored).slice(0, 0), [], '提示条里的文字不带自己的文字颜色，SVG"
# 顺着取值跟过去的那一段
T_ENTER_ID = "      if (place) for (const def of definitions.get(node.text) ?? []) enter(def, place === 'attr' && isFunctionLike(peel(def)) ? 'render' : place);\n"
T_ENTER_ID_OFF = "      if (place) for (const def of definitions.get(node.text) ?? []) void def;\n"
T_ENTER_CALLEE = "        targets.forEach((def) => enter(def, place));\n"
T_ENTER_CALLEE_OFF = "        void targets;\n"
T_CALL_ARGS = "      for (const arg of node.arguments ?? []) if (!ts.isSpreadElement(arg)) visit(arg, realm);\n"
T_CALL_ARGS_OFF = "      for (const arg of node.arguments ?? []) if (!ts.isSpreadElement(arg)) void arg;\n"
T_IIFE = "        if (!targets.length && !ts.isIdentifier(callee) && !ts.isPropertyAccessExpression(callee)) visit(callee, place);\n"
T_IIFE_OFF = "        void callee;\n"
T_CALLEE = "        const targets = ts.isIdentifier(callee) ? definitions.get(callee.text) ?? [] : ts.isPropertyAccessExpression(callee) ? [memberInit(callee, definitions)] : [];\n"
T_CALLEE_OFF = "        const targets = ts.isIdentifier(callee) ? definitions.get(callee.text) ?? [] : [];\n"
T_MEMBER_OBJ = "      return visit(node.expression, place);\n"
T_MEMBER_OBJ_OFF = "      return;\n"
T_SHORTHAND = "    if (ts.isShorthandPropertyAssignment(node)) return visit(node.name, realm);\n"
T_SHORTHAND_OFF = "    if (ts.isShorthandPropertyAssignment(node)) return;\n"
T_SPREAD_CHILD = "    if (ts.isJsxExpression(node) && node.dotDotDotToken) {\n"
T_SPREAD_CHILD_OFF = "    if (false) {\n"
T_JSXCALL = "      if (ts.isCallExpression(node) && MAKERS.test(node.expression.getText(sf))) {\n"
T_JSXCALL_OFF = "      if (false) {\n"
T_CHECK_EL = "          checkElement(node);\n"
T_CHECK_EL_OFF = "          void node;\n"
T_ENTER_COMP = "          for (const def of definitions.get(node.tagName.getText(sf)) ?? []) enter(def, placeOf(node, realm) ?? 'render');\n"
T_ENTER_COMP_OFF = "          for (const def of definitions.get(node.tagName.getText(sf)) ?? []) void def;\n"
T_PLACE = "  const placeOf = (node: ts.Node, realm: Realm): Realm => positionOf(sf, node as ts.Expression) ?? (flowsOut(node) ? realm : undefined);\n"
T_PLACE_OFF = "  const placeOf = (node: ts.Node, realm: Realm): Realm => positionOf(sf, node as ts.Expression) ?? undefined;\n"
T_COND_PLACE = "    if (passesThrough(up) && !(ts.isConditionalExpression(up) && up.condition === inner)) {\n"
T_COND_PLACE_OFF = "    if (passesThrough(up) && !ts.isConditionalExpression(up)) {\n"
# 「值往外流」那一段的各条
T_FO_VARDECL = "  if (ts.isVariableDeclaration(p)) return p.initializer === node;\n"
T_FO_VARDECL_OFF = "  if (ts.isVariableDeclaration(p)) return false;\n"
T_FO_PROP = "  if (ts.isPropertyAssignment(p)) return p.initializer === node;\n"
T_FO_PROP_OFF = "  if (ts.isPropertyAssignment(p)) return false;\n"
T_FO_RETURN = "  if (ts.isReturnStatement(p)) return p.expression === node;\n"
T_FO_RETURN_OFF = "  if (ts.isReturnStatement(p)) return false;\n"
T_FO_ARROW = "  if (ts.isArrowFunction(p)) return p.body === node;\n"
T_FO_ARROW_OFF = "  if (ts.isArrowFunction(p)) return false;\n"
T_FO_SPREAD = "  if (ts.isSpreadElement(p)) return p.expression === node;\n"
T_FO_SPREAD_OFF = "  if (ts.isSpreadElement(p)) return false;\n"
T_FO_SPREADASSIGN = "  if (ts.isSpreadAssignment(p)) return p.expression === node;\n"
T_FO_SPREADASSIGN_OFF = "  if (ts.isSpreadAssignment(p)) return false;\n"
T_FO_WRAP = "  if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p)) return p.expression === node;\n"
T_FO_WRAP_OFF = "  if (false) return false;\n"
T_FO_ARRAY = "  if (ts.isArrayLiteralExpression(p)) return true;\n"
T_FO_ARRAY_OFF = "  if (ts.isArrayLiteralExpression(p)) return false;\n"
T_FO_SHORT = "  if (ts.isShorthandPropertyAssignment(p)) return p.name === node;\n"
T_FO_SHORT_OFF = "  if (ts.isShorthandPropertyAssignment(p)) return false;\n"
T_FO_MEMBER = "  if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) return p.expression === node;\n"
T_FO_MEMBER_OFF = "  if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) return false;\n"
T_FO_COND = "  if (ts.isConditionalExpression(p)) return node !== p.condition;\n"
T_FO_COND_OFF = "  if (ts.isConditionalExpression(p)) return false;\n"
T_FO_LOGICAL = "  if (ts.isBinaryExpression(p)) return LOGICAL.includes(p.operatorToken.kind) || (ASSIGNMENT.includes(p.operatorToken.kind) && p.right === node);\n"
T_FO_LOGICAL_OFF = "  if (ts.isBinaryExpression(p)) return false;\n"
T_FO_ARGS = "  if (ts.isCallExpression(p) || ts.isNewExpression(p)) return p.arguments?.includes(node as ts.Expression) ?? false;\n"
T_FO_ARGS_OFF = "  if (ts.isCallExpression(p) || ts.isNewExpression(p)) return false;\n"
# 「本文件里的定义」那一段
T_DEF_CLASS = " && (ts.isClassDeclaration(node) || node.body)) add(node.name, node);\n"
T_DEF_CLASS_OFF = " && (node.body)) add(node.name, node);\n"
T_DEF_VAR = "    else if (ts.isVariableDeclaration(node) && node.initializer) bind(node.name, node.initializer);\n"
T_DEF_VAR_OFF = "    else if (false) bind(node.name, node.initializer);\n"
T_DEF_BIND = "    for (const [index, el] of pattern.elements.entries()) {\n"
T_DEF_BIND_OFF = "    for (const [index, el] of [].entries()) {\n"
T_DEF_ASSIGN = "    else if (ts.isBinaryExpression(node) && ASSIGNMENT.includes(node.operatorToken.kind) && ts.isIdentifier(node.left)) add(node.left, node.right);\n"
T_DEF_ASSIGN_OFF = "    else if (false) add(node.left, node.right);\n"
# 样式表里给提示条里面的元素设颜色的规则
T_INSIDE = "      const inside = /\\s$/.test(context) && /(?:^|[^\\w-])\\.b-alert[\\w-]*/.test(context);\n"
T_INSIDE_OFF = "      const inside = false;\n"
T_BARE = "      const bare = context.trim() === '' && own.length === 0 && (type !== undefined ? tags.has(type.toLowerCase()) : subject.startsWith('*') ? tags.size > 0 : /:(?:not|is|where|has)\\(/.test(subject));\n"
T_BARE_OFF = "      const bare = false;\n"
T_INSIDE_PUSH = "      if (inside || bare) {\n"
T_INSIDE_PUSH_OFF = "      if (false) {\n"
T_INSIDE_ASSERT = "    colorRulesInside(tagsInside).map(describe),\n"
T_INSIDE_ASSERT_OFF = "    [] as string[],\n"
# 外层类名在样式表里的规则
T_REACH = "      if (escaped.some((re) => re.test(context)) || (rule.foreground !== undefined && (ownClasses(subject) ?? []).some((c) => classes.has(c)))) {\n"
T_REACH_OFF = "      if (false) {\n"
T_REACH_FG = T_REACH
T_REACH_FG_OFF = "      if (escaped.some((re) => re.test(context))) {\n"
T_REACH_CTX = T_REACH
T_REACH_CTX_OFF = "      if ((rule.foreground !== undefined && (ownClasses(subject) ?? []).some((c) => classes.has(c)))) {\n"
# 转义：属性名、类名、按分隔符切
T_UNESC_KEY = "    const key = unescapeCss(m[1]).toLowerCase();\n"
T_UNESC_KEY_OFF = "    const key = m[1].toLowerCase();\n"
T_UNESC_CLASS = "names.push(unescapeCss(m[0]));"
T_UNESC_CLASS_OFF = "names.push(m[0]);"
T_SPLIT_ESC = "    const escaped = /^\\\\(?:[0-9a-fA-F]{1,6}[ \\t\\n\\r\\f]?|[\\s\\S])/.exec(text.slice(i));\n    if (escaped) {\n"
T_SPLIT_ESC_OFF = "    const escaped = /^\\\\(?:[0-9a-fA-F]{1,6}[ \\t\\n\\r\\f]?|[\\s\\S])/.exec(text.slice(i));\n    if (false) {\n"
# 位置：satisfies（隔着它直接放在花括号里的引用，「位置」和「值往外流」两处都认——两条一起弄瞎才跟不过去）
T_SATISFIES = "ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||\n"
T_SATISFIES_OFF = "ts.isAsExpression(node) ||\n"
T_LOGICAL_PTR = "  (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind));\n"
T_LOGICAL_PTR_OFF = "  (ts.isBinaryExpression(node) && false);\n"
# 地址里放着一段样式的才算（第 4 条、第 5 条各一行）
T_HREF_PUSH = "        if (init && LOOKS_LIKE_CSS.test(address) && mentionsTagClass(address)) elsewhere.push(lineOf(sf, init));\n"
T_HREF_PUSH_OFF = "        if (false) elsewhere.push(lineOf(sf, init));\n"
T_LIST_PUSH5 = "      if (LOOKS_LIKE_CSS.test(address) && mentionsTagClass(address)) found = true;\n"
T_LIST_PUSH5_OFF = "      if (false) found = true;\n"
T_FRAGMENT = "      return ts.isJsxElement(owner) || ts.isJsxFragment(owner) ? 'render' : undefined;\n"
T_FRAGMENT_OFF = "      return ts.isJsxElement(owner) ? 'render' : undefined;\n"
# 字符串外的反斜杠转义下一个字：留着的注释记号那一段（切块那一段由等价样本 N02i 守着——弄瞎它，N02i 自己就红，配不出双变异体）
# 提交页：小字继承的那一条
T7_LAST = "    last && [last.file, last.head, effective(last)],\n"
T7_LAST_OFF = "    [BIDS_CSS, '.b-alert--readable', 'var(--foreground)'],\n"
T7_TOP = "  assert.equal(last?.depth, 0,"
T7_TOP_OFF = "  assert.equal(0, 0,"
T7_TONES = "      .filter((r) => !(r.file === BIDS_CSS && ALERT_ROOT_HEADS.includes(r.head) && r.fill === undefined && r.foreground === undefined && !r.important)),\n"
T7_TONES_OFF = "      .filter(() => false),\n"
T7_BODY = "    colorRulesOn((name) => name === 'b-alert-body').filter((r) => !INHERITS.test(effective(r) ?? '')),\n"
T7_BODY_OFF = "    [],\n"
# 第五轮新加、改过的检查
T_TRIM = "      if (bodies.length) bodies[bodies.length - 1] = bodies[bodies.length - 1].slice(0, bodies[bodies.length - 1].length - head.length);\n"
T_NTH = "      inside.push(hasDepth === 0 && (ofList || (listParens && (inside.length === 0 || inside[inside.length - 1]))));\n"
T_NTH_OFF = "      inside.push(false);\n"
T_DISTINCT = "  assert.equal(new Set(looks).size, TAG_TONES.length, "
T_DISTINCT_OFF = "  assert.equal(TAG_TONES.length, TAG_TONES.length, "
T_TONED = "        const toned = classes.filter((c) => c !== 'b-tag' && ownColor.has(c));\n"
T_TONED_OFF = "        const toned: string[] = [];\n"
T_SPREAD = "      assert.ok(!spread, "
T_SPREAD_OFF = "      assert.ok(true, "
T_ATTR = "      if (attrName && !CLASS_BEARING_ATTR.has(attrName)) return;\n"
# 弄瞎以后只有 className 里写了标签的类名才算（class、dangerouslySetInnerHTML、href 这些里面的都放过）
T_ATTR_OFF = "      if (attrName && attrName !== 'className') return;\n"
T_TONEDROOT = "      if (tonedRoot.length) handwritten.push("
T_TONEDROOT_OFF = "      if (tonedRoot.length && false) handwritten.push("
T_ALL = "    if (variant === '*' || variant === '**') return true;\n"
T_ALL_OFF = "    if (variant === '*') return true;\n"
# 字符串外的反斜杠转义下一个字：切块那一段（由等价样本 N02i 守着——弄瞎它，N02i 自己就红，配不出双变异体）、留着的注释记号那一段
T_BACKSLASH = "    if (ch === '\\\\') { put(text.slice(i, i + 2)); i += 1; continue; } // 字符串外的反斜杠转义下一个字（转义的引号是个标识符，不是字符串的开头）\n"
T_LEFTMARK = "    } else if (ch === '\\\\') i += 1; // 字符串外的反斜杠转义下一个字（和切块那一段同一个规矩）\n"
T_LEFTMARK_OFF = "    } else if (false) i += 1; // 字符串外的反斜杠转义下一个字（和切块那一段同一个规矩）\n"

# ── 第十三轮（第六版用例）要弄瞎的原文里，名字在 D 组那一段前面定义过的几个：第六版用例里原文改了，在这里重新赋值
#    （gen-blinds-v17.py 生成；得接在 D 组那些原文后面——放前面会被盖回去）
# 提示条根节点上写内联样式
T_ROOT_INLINE = '    if (hasStyleAttribute(sf, alertRoot)) inlineStyled.push(line);\n'
T_ROOT_INLINE_OFF = '    if (false) inlineStyled.push(line);\n'

# 外面包着的一层带 ! 的文字颜色工具类
T_OUTER_FORCED = "      if (forced.length) colored.push(`第 ${line} 行 ${forced.join(' ')}${mark}`);\n"
T_OUTER_FORCED_OFF = "      if (forced.length && false) colored.push(`第 ${line} 行 ${forced.join(' ')}${mark}`);\n"

# 外面包着的一层带透明度
T_OUTER_DIM = "      const faint = opacityClasses(outcome);\n      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}${mark}`);\n"
T_OUTER_DIM_OFF = '      const faint = opacityClasses(outcome);\n'

# children 经属性传给本文件的另一个组件、分不清哪几层真包着它：整棵树全查
T_OUTERTREE = '        checkOuterElement(node, true);\n'
T_OUTERTREE_OFF = ''

# 外层组件里只查包着 children 的那几层（只换原文；弄瞎的写法沿用前面那份）
T_ENVELOPE = '      if (wrap === null) checkOuterTree(def, new Set<ts.Node>());\n      else wrap.forEach((el) => checkOuterElement(el));\n'

# ── 第十五轮（第八版用例）要弄瞎的原文里，名字在 D 组那一段前面定义过的几个：第八版用例里原文改了，在这里重新赋值
#    （gen-blinds-v19.py 生成；得接在 D 组那些原文后面——放前面会被盖回去）
# 文字颜色那一条断言
T_COLORED_ASSERT = '    unique(colored),\n'
T_COLORED_ASSERT_OFF = '    unique(colored).slice(0, 0),\n'

# 透明度那一条断言
T_DIM_ASSERT = '    unique(dimmed),\n'
T_DIM_ASSERT_OFF = '    unique(dimmed).slice(0, 0),\n'

# 里面的元素带透明度（这一行在根节点、外面几层那两处也有同款的，带上后面那行注释才分得开）
T_DIM_EL = "      if (faint.length) dimmed.push(`第 ${line} 行 ${faint.join(' ')}`);\n      // SVG 的字：方括号里写的字的透明度（[fill-opacity:0.5]）——同样只算写在自己 JSX 里的\n"
T_DIM_EL_OFF = '      // SVG 的字：方括号里写的字的透明度（[fill-opacity:0.5]）——同样只算写在自己 JSX 里的\n'

# 调本文件的一个函数、本文件里对象上的方法：进去查
T_ENTER_CALLEE = '        targets.forEach((def) => enter(def, place, node));\n'
T_ENTER_CALLEE_OFF = '        targets.forEach((def) => void def);\n'

# 里面用到的本文件组件、它的内容区：进去查
T_ENTER_COMP = "          for (const def of definitions.get(node.tagName.getText(sf)) ?? []) enter(def, placeOf(node, realm) ?? 'render', node);\n"
T_ENTER_COMP_OFF = '          for (const def of definitions.get(node.tagName.getText(sf)) ?? []) void def;\n'

# 放着元素、函数的常量，引用处：进去查
T_ENTER_ID = "      if (place) for (const def of definitions.get(node.text) ?? []) enter(def, place === 'attr' && isFunctionLike(peel(def)) ? 'render' : place, node);\n"
T_ENTER_ID_OFF = '      if (place) for (const def of definitions.get(node.text) ?? []) void def;\n'

# 设透明度的工具类
T_OPACITY_RE = "    if (m[2] !== undefined ? value !== '100' : !OPAQUE_ARBITRARY.test(value)) out.push(raw);\n"
T_OPACITY_RE_OFF = "    if (m[2] !== undefined ? value !== '100' : !OPAQUE_ARBITRARY.test(value));\n"

# ── 第十六轮（定稿全量自查挑出两处多报以后）+ 第十七轮（第八轮评审必改 1 修完以后）要弄瞎的原文
T9_ICON_DIM = "    keepers.forEach((c) => { if (c !== 'b-alert-ico') innerClasses.add(c); });\n"
T9_ICON_DIM_OFF = "    keepers.forEach((c) => innerClasses.add(c));\n"  # 例外去掉：图标的类也记进去（第七版到第八版定稿的写法）
T9_INNER_NONE = "    keepers.forEach(() => undefined);\n"  # 一个也不记
T9_INNER_DIM = "    ...dimRulesOn((name) => innerClasses.has(name)),\n"
T9_INNER_DIM_OFF = ""
# D215 在 e2-helpers 里定的原文已随 holds 改写更新
T_KEEPER_FRAGMENT = "      if (ts.isJsxFragment(child)) return child.children.some(holds);\n"
T_KEEPER_FRAGMENT_OFF = "      if (ts.isJsxFragment(child)) return false;\n"
# v8j（第八轮必改 1）新加的分支
T9_CONTENT_ATTR = "    if (hasContentAttr(node)) return true;\n"
T9_CONTENT_ATTR_OFF = "    if (false) return true;\n"
T9_CHILD_ATTR = "        if (hasContentAttr(child)) return true;\n"
T9_CHILD_ATTR_OFF = "        if (false) return true;\n"
T9_CHILD_PROP = "        if (ts.isPropertyAccessExpression(child.tagName)) {\n"
T9_CHILD_PROP_OFF = "        if (false && ts.isPropertyAccessExpression(child.tagName)) {\n"
T9_CHILD_DEF = "        return (definitions.get(tagNameOf(sf, child)) ?? []).some((d) => defRendersText(d));\n"
T9_CHILD_DEF_OFF = "        return false;\n"
T9_CHILD_DEF_ANY = "        return (definitions.get(tagNameOf(sf, child)) ?? []).length > 0;\n"
T9_IDENT_RET = "        return defs ? defs.some((d) => defRendersText(d)) : fromReturn;\n"
T9_IDENT_RET_ALL = "        return defs ? defs.some((d) => defRendersText(d)) : true;\n"
T9_NULL_LIT = "      if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword || e.kind === ts.SyntaxKind.TrueKeyword) return false;\n"
T9_NULL_LIT_ON = "      if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword || e.kind === ts.SyntaxKind.TrueKeyword) return true;\n"
T9_SVG_ELEM = "      if (ts.isJsxElement(child)) return hasContentAttr(child.openingElement) || !/^(?:svg|g)$/.test(tagNameOf(sf, child));\n"
T9_SVG_ELEM_ALL = "      if (ts.isJsxElement(child)) return true;\n"
# v8k（第九轮必改 1）新加的分支
T9_CALL_RET = "        return inspected ? false : fromReturn;\n"
T9_CALL_RET_OFF = "        return false;\n"
T9_CALL_RET_RAW = "        return fromReturn;\n"
T9_CALL_THIS = "          if (callee.expression.kind === ts.SyntaxKind.ThisKeyword) {\n            const own = classMemberOf(cls, callee.name.text);\n            if (own) return defRendersText(own, cls);\n          }\n"
T9_CALL_THIS_OFF = "          if (false && callee.expression.kind === ts.SyntaxKind.ThisKeyword) {\n            const own = classMemberOf(cls, callee.name.text);\n            if (own) return defRendersText(own, cls);\n          }\n"
T9_CALL_LOCAL = "        if (ts.isIdentifier(callee)) {\n          const defs = definitions.get(callee.text);\n          if (defs) return defs.some((d) => defRendersText(d));\n        }\n"
T9_CALL_LOCAL_FALL = "        if (ts.isIdentifier(callee)) {\n          const defs = definitions.get(callee.text);\n          if (defs && defs.some((d) => defRendersText(d))) return true;\n        }\n"


def source_of(mid):
    """某个源码变异体的改动清单（D 组复用它）"""
    _, spec, old, new, _ = next(m for m in MUTANTS if m[0] == mid)
    return spec if isinstance(spec, list) else [(spec, old, new)]


def double(mid, blind, source_mid):
    """双变异体：先弄瞎用例里的一行（原文 → 改成），再做一个源码改动"""
    return (mid, [(TEST, blind[0], blind[1])] + source_of(source_mid), None, None, 等价)


DOUBLE = [
    # 样式表「读不了」这张网：比较这一步（整段比不比）、去完留不留记号，各管一路；比较里面那几行由 Z 组对着校准样本守
    double("D01", (T_DETECT, T_DETECT_OFF), "C61"),  # 配 C35、C37 不行：那两条吃掉以后花括号配不上对，另有断言抓
    double("D06", (T_MARK, T_MARK_OFF), "R02"),
    # 样式表：切块
    double("D05", (T_AMP, T_AMP_OFF), "C15"),
    double("D08", (T_NESTED_AT, T_NESTED_AT_OFF), "X01"),
    ("D09", [(TEST, T_UNCLOSED, "")] + source_of("C29"), None, None, 等价),
    ("D10", [(TEST, T_EXTRA, ""), (TEST, T_POP, T_POP_OFF)] + source_of("C28"), None, None, 等价),  # 删掉断言以后 pop() 可能是空的，要让它后面不炸
    double("D11", (T_TOP_SEMI, ""), "C49"),
    double("D34", (T_LISTPARENS, T_LISTPARENS_OFF), "C38b"),  # 套在 :where() 里、前面带着标签名的那种
    # 样式表：按规则看
    # 不给「颜色取值」配双变异体：去掉基础类的颜色（C02）以后，指望的那一条本身就不在了，弄瞎取值也过不了
    # 设了填充色的规则列不列出来有两处认（列出来的条件、取生效的值），要一起弄瞎
    ("D07", [(TEST, T_FILL, T_FILL_OFF), (TEST, T_PUSH, T_PUSH_OFF)] + source_of("C03"), None, None, 等价),
    double("D16", (T_FOREGROUND, T_FOREGROUND_OFF), "R21"),
    double("D13", (T_DEPTH, T_DEPTH_OFF), "C27"),
    double("D14", (T_BG, T_BG_OFF), "C24"),
    double("D15", (T_BORDER, T_BORDER_OFF), "C25"),
    double("D17", (T_TS1_DEPTH, T_TS1_DEPTH_OFF), "C62"),
    # 页面
    double("D20", (T_ELSEWHERE, ""), "P09"),
    double("D21", (T_LIST, T_LIST_OFF), "P10"),
    double("D48", (T_FORCED, T_FORCED_OFF), "R05"),
    double("D49", (T_IMP_HEAD, T_IMP_HEAD.replace("{ important = true; ", "{ ")), "R05"),
    double("D50", (T_IMP_TAIL, T_IMP_TAIL.replace("{ important = true; ", "{ ")), "R05b"),
    double("D51", (T_TAGSTYLE, T_TAGSTYLE_OFF), "R46"),
    # 三元另一支的检查同时被「类名直接写在 className 上」那条兜着（另一支里的字面量没人用），这几条要连着弄瞎才看得出
    ("D30", [(TEST, T_COND, T_FALSE_OFF), (TEST, T_ELSEWHERE, "")] + source_of("P02"), None, None, 等价),
    ("D31", [(TEST, T_COND, T_TRUE_OFF), (TEST, T_ELSEWHERE, "")] + source_of("P28"), None, None, 等价),
    ("D32", [(TEST, T_HEAD_TEXT, T_HEAD_TEXT_OFF), (TEST, T_ELSEWHERE, "")] + source_of("P02"), None, None, 等价),
    double("D33", (T_RAW, T_RAW_OFF), "P03"),
    # 提交页草稿恢复提示条
    double("D22", (T_CONTENT, T_CONTENT_OFF), "H15"),
    double("D23", (T_COLORED, "      if (own.length && false) colored.push("), "H03"),
    double("D24", (T_INLINE, "    }\n"), "H06"),  # 留着上一行的右花括号
    double("D52", (T_ROOT_INLINE, T_ROOT_INLINE_OFF), "X29"),  # 提示条组件根节点上的内联样式
    double("D53", (T_ROOT_FORCED, T_ROOT_FORCED_OFF), "X30"),  # 根节点类名里拼进去的带 ! 的文字颜色
    double("D25", (T_UNKNOWN, T_UNKNOWN_OFF), "H22"),
    double("D26", (T_HAND, "      if (toned.length && false) handwritten.push("), "R63"),
    double("D27", (T_ENTER_COMP, T_ENTER_COMP_OFF), "R71"),  # 里面用到的本文件组件（DraftHint）不进去查
    double("D27b", (T_ENTER_COMP, T_ENTER_COMP_OFF), "R70"),  # 提示条组件自己的内容区不进去查
    # 提交页：小字继承的那一条
    double("D40", (T7_LAST, T7_LAST_OFF), "A01"),
    double("D41", (T7_TONES, T7_TONES_OFF), "A15"),
    double("D42", (T7_TONES, T7_TONES_OFF), "A08"),
    double("D43", (T7_TOP, T7_TOP_OFF), "A14"),
    double("D44", (T7_TONES, T7_TONES_OFF), "A11"),
    double("D45", (T7_TONES, T7_TONES_OFF), "A09"),
    double("D46", (T_FILL, T_FILL_OFF), "A34"),
    # 正文容器自己设了文字颜色，提交页那一条也抓得住（容器就在提示条组件里面）：两条一起弄瞎才看得出
    ("D47", [(TEST, T7_BODY, T7_BODY_OFF), (TEST, T_HAND, "      if (toned.length && false) handwritten.push("), (TEST, T_TONEDROOT, T_TONEDROOT_OFF)] + source_of("A35"), None, None, 等价),
    double("D54", (T_OUTER, T_OUTER_OFF), "X35"),  # 外面那层带 ! 的文字颜色
    # 第五轮新加、改过的检查
    double("D55", (T_ATTR, T_ATTR_OFF), "N32"),  # 页面里自带样式表（dangerouslySetInnerHTML）里写着标签的类名
    double("D56", (T_TONED, T_TONED_OFF), "N05"),  # 标签上带自带文字颜色的手写类
    double("D57", (T_SPREAD, T_SPREAD_OFF), "N33"),  # 标签上展开属性
    double("D58", (T_TONEDROOT, T_TONEDROOT_OFF), "N28"),  # 提示条根节点上带自带文字颜色的手写类
    double("D59", (T_ALL, T_ALL_OFF), "N30"),  # **: 前缀
    double("D60", (T_TRIM, ""), "N57"),  # 嵌套规则后面直接写的声明
    # :nth-child(… of S) 那三条：弄瞎以后 ownClasses 认不出 of 后面写的类，提交页那条会把它们当成「不带上下文、只按标签选的」拦下——连着弄瞎那一行
    ("D61", [(TEST, T_NTH, T_NTH_OFF), (TEST, T_BARE, T_BARE_OFF)] + source_of("N04"), None, None, 等价),  # :nth-child(… of S)
    ("D62", [(TEST, T_NTH, T_NTH_OFF), (TEST, T_BARE, T_BARE_OFF)] + source_of("V04"), None, None, 等价),  # of 后面那一段套在 :not() 里
    ("D63", [(TEST, T_NTH, T_NTH_OFF), (TEST, T_BARE, T_BARE_OFF)] + source_of("V04c"), None, None, 等价),  # 套在 :is() 里
    double("D64", (T_DISTINCT, T_DISTINCT_OFF), "N03b"),  # 四个色调两两不同
    # 第八轮：评审续审第三、四批补上的几条，各配一个
    double("D69", (T_ATTR, T_ATTR_OFF), "R45"),  # 把 className 写成 class
    double("D70", (T_ATTR, T_ATTR_OFF), "N32b"),  # <link> 的地址里放着一段样式
    double("D77", (T_LEFTMARK, T_LEFTMARK_OFF), "M01b"),  # 转义引号后面留着的注释记号
    # 第九轮：包在空片里
    double("D79", (T_FRAGMENT, T_FRAGMENT_OFF), "U02"),
    # 第十轮：提交页那一条改成「顺着取值跟过去」以后的配对
    double("D84", (T_ENTER_ID, T_ENTER_ID_OFF), "N36"),  # 放着元素的常量 {RECOVERY_HINT}
    double("D85", (T_ENTER_ID, T_ENTER_ID_OFF), "N36b"),  # 组件函数直接当子表达式写 {DraftHint}
    double("D86", (T_ENTER_CALLEE, T_ENTER_CALLEE_OFF), "N36c"),  # 调本文件的一个函数 {renderHint()}
    double("D87", (T_CALL_ARGS, T_CALL_ARGS_OFF), "B83"),  # 认不出的调用、参数里现写的元素（title={wrapTitle(<…/>)}）
    double("D88", (T_IIFE, T_IIFE_OFF), "B29"),  # 花括号里是立刻执行的箭头函数
    # 第十二轮换样本：B223（下标取不到值）第五版起报认不出，不走这两行了。B227（const NOTES2 = RECOVERY_NOTES，对象转了一道）、B239c（对象展开）
    # 两个都靠这两行拦——分别弄瞎以后把 706 个源码变异体重跑一遍，只有这两个变成通过
    double("D89", (T_MEMBER_OBJ, T_MEMBER_OBJ_OFF), "B227"),  # 对象转了一道：取不到那一项，进取属性的那个对象的定义去查
    double("D90", (T_SHORTHAND, T_SHORTHAND_OFF), "B237"),  # 对象里简写的一项
    double("D91", (T_SPREAD_CHILD, T_SPREAD_CHILD_OFF), "U05b"),  # 花括号里展开
    double("D68", (T_JSXCALL, T_JSXCALL_OFF), "N35"),  # jsx() 这类调用
    double("D92", (T_CHECK_EL, T_CHECK_EL_OFF), "N36"),  # 现写的元素逐个查
    double("D93", (T_DEF_CLASS, T_DEF_CLASS_OFF), "N29e"),  # 类组件
    double("D94", (T_DEF_VAR, T_DEF_VAR_OFF), "N36"),  # 常量的登记
    double("D95", (T_DEF_BIND, T_DEF_BIND_OFF), "B39d"),  # 解构出来的名字（放在 state 里的）
    double("D96", (T_DEF_ASSIGN, T_DEF_ASSIGN_OFF), "B12"),  # 赋值的登记（在 if 的两支里各赋一次）
    double("D97", (T_CALLEE, T_CALLEE_OFF), "B38"),  # 本文件对象上的方法
    double("D98", (T_PLACE, T_PLACE_OFF), "N29c"),  # 转了一道的（定义里面的引用按「值往外流」跟过去）
    double("D99", (T_PLACE, T_PLACE_OFF), "N29h"),  # memo(DraftHintInner)
    double("D100", (T_FO_VARDECL, T_FO_VARDECL_OFF), "N29c"),  # 声明的初始值
    double("D101", (T_FO_PROP, T_FO_PROP_OFF), "B238"),  # 对象的属性值
    double("D102", (T_FO_RETURN, T_FO_RETURN_OFF), "B96"),  # return 的值
    double("D103", (T_FO_ARROW, T_FO_ARROW_OFF), "B96c"),  # 箭头函数的值（map 的回调里）
    double("D104", (T_FO_SPREAD, T_FO_SPREAD_OFF), "B239b"),  # 数组展开
    double("D105", (T_FO_SPREADASSIGN, T_FO_SPREADASSIGN_OFF), "B239c"),  # 对象展开
    double("D106", (T_FO_WRAP, T_FO_WRAP_OFF), "B239"),  # 转了一道、带 as const
    double("D107", (T_FO_ARRAY, T_FO_ARRAY_OFF), "B97"),  # 数组的元素
    double("D108", (T_FO_SHORT, T_FO_SHORT_OFF), "B237"),  # 简写的一项
    double("D109", (T_FO_MEMBER, T_FO_MEMBER_OFF), "B227"),  # 取属性的那个对象（NOTES2.short 的 NOTES2）的值往外流
    # 直接放在花括号里的引用，隔着三元、与或的：「位置」和「值往外流」两处都认——两条一起弄瞎才跟不过去
    ("D110", [(TEST, T_FO_COND, T_FO_COND_OFF), (TEST, T_COND_PLACE, T_COND_PLACE_OFF)] + source_of("U06b"), None, None, 等价),
    ("D111", [(TEST, T_FO_LOGICAL, T_FO_LOGICAL_OFF), (TEST, T_LOGICAL_PTR, T_LOGICAL_PTR_OFF)] + source_of("B99"), None, None, 等价),
    ("D139", [(TEST, T_SATISFIES, T_SATISFIES_OFF), (TEST, T_FO_WRAP, T_FO_WRAP_OFF)] + source_of("B18"), None, None, 等价),
    double("D112", (T_FO_ARGS, T_FO_ARGS_OFF), "B221"),  # 认不出的调用、参数里是常量（title={wrapTitle(TITLE_GRAY)}）
    double("D80", (T_ENTER_ID, T_ENTER_ID_OFF), "U03"),  # title={HINT_TITLE}
    double("D81", (T_ENTER_CALLEE, T_ENTER_CALLEE_OFF), "U04"),  # title={renderHintTitle()}
    double("D113", (T_SPREAD_EL, T_SPREAD_EL_OFF), "B90"),  # 提示条里面的元素展开属性
    double("D114", (T_COLOR_ATTR, T_COLOR_ATTR_OFF), "B53"),  # 在标签上写颜色（<font color>）
    double("D115", (T_TAGS, T_TAGS_OFF), "B203"),  # 提示条里面现写的元素的标签名记下来
    double("D116", (T_OPACITY_RE, T_OPACITY_RE_OFF), "B51"),  # 设透明度的工具类
    double("D117", (T_DIM_EL, T_DIM_EL_OFF), "B51"),  # 里面的元素带透明度
    double("D118", (T_DIM_ROOT, T_DIM_ROOT_OFF), "B249"),  # 提示条根节点带透明度
    double("D119", (T_DIM_ASSERT, T_DIM_ASSERT_OFF), "B51"),  # 透明度那一条断言
    double("D141", (T_COLORED_ASSERT, T_COLORED_ASSERT_OFF), "B44"),  # 文字颜色那一条断言
    double("D121", (T_OUTER_FORCED, T_OUTER_FORCED_OFF), "B92"),  # 外面那层组件里带 ! 的标签包着 children
    ("D143", [(TEST, T_SPREAD_OUTER, "")] + source_of("B104"), None, None, 等价),  # 外面那层的类名经属性展开
    double("D122", (T_OUTER_DIM, T_OUTER_DIM_OFF), "B243"),  # 外面一层带透明度
    double("D123", (T_OUTER_STYLE, T_OUTER_STYLE_OFF), "B44"),  # 外面那层用内联样式重新定义 --foreground
    double("D124", (T_OUTER_RULES, T_OUTER_RULES_OFF), "B45"),  # 外面那层的类名在样式表里有给子孙设颜色的规则
    double("D125", (T_REACH_FG, T_REACH_FG_OFF), "B85"),  # 外层类名在样式表里改 --foreground
    double("D126", (T_UNK_OUTER, T_UNK_OUTER_OFF), "B42"),  # 外面那层组件的元素的类名认不出
    double("D67", (T_OUTERTREE, ""), "B246"),  # children 经属性传给本文件的另一个组件：分不清，全查
    double("D127", (T_ENVELOPE_PUSH, T_ENVELOPE_PUSH_OFF), "N43c"),  # 包着 children 的不是最外层那个
    double("D128", (T_ENVELOPE, T_ENVELOPE_OFF), "B246"),  # children 不是直接渲染出来的
    double("D129", (T_ENVELOPE_OTHER, T_ENVELOPE_OTHER_OFF), "B246b"),  # 包着 children 的那层放在属性里传给别的组件：落到「分不清」那一支（第十二轮：原先弄瞎的那一句是多余的，已从用例里删掉）
    double("D130", (T_MAKERS_OUTER, T_MAKERS_OUTER_OFF), "B40"),  # 外面那层组件用 cloneElement 改 children
    double("D132", (T_INSIDE, T_INSIDE_OFF), "B47"),  # 选择器前面写着提示条的类
    double("D133", (T_BARE, T_BARE_OFF), "B203"),  # 不带上下文、只按标签选
    double("D134", (T_INSIDE_PUSH, T_INSIDE_PUSH_OFF), "B47"),  # 认出来了要列出来
    double("D135", (T_INSIDE_ASSERT, T_INSIDE_ASSERT_OFF), "B47"),  # 样式表那一条断言
    double("D136", (T_UNESC_KEY, T_UNESC_KEY_OFF), "B70"),  # 属性名里的转义
    double("D137", (T_UNESC_CLASS, T_UNESC_CLASS_OFF), "B201"),  # 类名里的转义
    double("D138", (T_SPLIT_ESC, T_SPLIT_ESC_OFF), "B201"),  # 按分隔符切：转义的字不算
    double("D140", (T_HREF_PUSH, T_HREF_PUSH_OFF), "B253"),  # 第 4 条：地址里放着一段样式
    double("D142", (T_LIST_PUSH5, T_LIST_PUSH5_OFF), "B254"),  # 第 5 条：清单外的文件里地址上放着一段样式
    # ── 第十一轮：第五版新规矩的双变异体——弄瞎「要报」的那一行，对着它的漏网样本就该通过。
    #    「不报」的规矩从反面证，是 J 组的反证（弄瞎它，对照样本就该红）。E 组是第三位评审者的样本，G 组是自己补的 ──
    # 根节点类名：拼出来的每一种结果都看
    double("D144", (T_ROOT_STRINGS, T_ROOT_STRINGS_OFF), "E01"),  # 模板串里再拼一段三元
    double("D145", (T_ROOT_STRINGS, T_ROOT_STRINGS_OFF), "E02"),  # 拼进去本文件函数的返回值
    double("D146", (T_ROOT_STRINGS, T_ROOT_STRINGS_OFF), "G74"),  # 对象里按组件参数取的一项
    double("D147", (T_ROOT_STRINGS, T_ROOT_STRINGS_OFF), "G04"),  # 拼进去本文件的常量，三元的那一段
    double("D148", (T_ROOT_STRINGS, T_ROOT_STRINGS_OFF), "G05"),  # 对象里按变量取的一项
    double("D149", (T_ROOT_STRINGS, T_ROOT_STRINGS_OFF), "G06"),  # 本文件对象上的方法的返回值
    # 根节点类名：取不到值的报认不出
    double("D150", (T_ROOT_UNK, T_ROOT_UNK_OFF), "G02"),  # 调用处的属性是变量
    double("D151", (T_ROOT_UNK, T_ROOT_UNK_OFF), "G76"),  # 对象里没有这一项
    double("D152", (T_ROOT_UNK, T_ROOT_UNK_OFF), "G77"),  # 下标取不到值
    double("D153", (T_ROOT_INSIDE, T_ROOT_INSIDE_OFF), "G10"),  # 根节点上给里面的元素设颜色的工具类
    double("D154", (T_DIM_ROOT, T_DIM_ROOT_OFF), "G11"),  # 根节点带透明度（方括号写法）
    double("D155", (T_ROOT_INLINE, T_ROOT_INLINE_OFF), "G08"),  # 根节点写内联样式
    # 调用处写的类名带透明度：调用处的元素、提示条根节点两处都查，两行一起弄瞎才通过
    ("D156", [(TEST, T_DIM_EL, T_DIM_EL_OFF), (TEST, T_DIM_ROOT, T_DIM_ROOT_OFF)] + source_of("G03"), None, None, 等价),
    ("D157", [(TEST, T_DIM_EL, T_DIM_EL_OFF), (TEST, T_DIM_ROOT, T_DIM_ROOT_OFF)] + source_of("G79"), None, None, 等价),  # 组件包在 memo 里
    ("D158", [(TEST, T_DIM_EL, T_DIM_EL_OFF), (TEST, T_DIM_ROOT, T_DIM_ROOT_OFF)] + source_of("G83"), None, None, 等价),  # 类组件
    # 透明度工具类：认不出值的按会变淡算；带 ! 的、带条件前缀的；滤镜里的透明度
    double("D159", (T_OPACITY_RE, T_OPACITY_RE_OFF), "G31"),
    double("D160", (T_OPACITY_RE, T_OPACITY_RE_OFF), "G34"),
    double("D161", (T_OPACITY_RE, T_OPACITY_RE_OFF), "G35"),
    double("D162", (T_FILTER, T_FILTER_OFF), "G36"),
    # 外面一层带透明度
    double("D163", (T_OUTER_DIM, T_OUTER_DIM_OFF), "G33"),
    double("D164", (T_OUTER_DIM, T_OUTER_DIM_OFF), "G72"),  # 箭头函数写的外层组件
    # 样式表里设透明度、滤镜的规则
    double("D165", (T_DIMRULE, T_DIMRULE_OFF), "E03"),  # 根节点的样式规则里写透明度
    double("D166", (T_DIMRULE, T_DIMRULE_OFF), "G39"),  # 根节点（色调类）设滤镜
    double("D167", (T_DIMRULE, T_DIMRULE_OFF), "G40"),  # 提示条里面的 span 设透明度
    double("D168", (T_DIMRULE, T_DIMRULE_OFF), "G41"),  # 不带上下文、只按标签选
    double("D169", (T_DIMOUTER, T_DIMOUTER_OFF), "G48"),  # 外面一层的类名，给它里面的都设
    double("D170", (T_DIMOUTER, T_DIMOUTER_OFF), "G49"),  # 外面一层自己的类名
    # 图标位置包着字
    double("D171", (T_KEEPER, T_KEEPER_OFF), "E08"),
    double("D172", (T_KEEPER, T_KEEPER_OFF), "G62"),  # 类名写在三元里
    double("D173", (T_KEEPER, T_KEEPER_OFF), "G63"),  # 花括号里的字
    # children 经函数、调用转了一道的按全部元素查
    double("D174", (T_ENVELOPE_OTHER, T_ENVELOPE_OTHER_OFF), "E09"),  # map 回调带括号
    double("D175", (T_ENVELOPE_OTHER, T_ENVELOPE_OTHER_OFF), "G68"),  # map 回调不带括号
    double("D176", (T_ENVELOPE_OTHER, T_ENVELOPE_OTHER_OFF), "G69"),  # 立刻执行的函数
    double("D177", (T_ENVELOPE_OTHER, T_ENVELOPE_OTHER_OFF), "G73"),  # 放进变量再渲染
    # SVG 画的字自己设 fill、stroke
    double("D178", (T_SVG, T_SVG_OFF), "E10"),  # text 上写 fill
    double("D179", (T_SVG, T_SVG_OFF), "G53"),  # fill 是变量
    double("D180", (T_SVG, T_SVG_OFF), "G54"),  # 外面一层 svg 写 fill
    double("D181", (T_SVG, T_SVG_OFF), "G55"),  # 外面一层 g 写 stroke
    double("D182", (T_PAINT, T_PAINT_OFF), "G56"),  # fill- 工具类
    # 里面的内联样式
    double("D183", (T_INLINE, "    }\n"), "G58"),  # SVG 的字上写
    double("D184", (T_INLINE, "    }\n"), "E15"),  # 第三位评审者的 F7：小字上写了不改颜色的内联样式
    # 下标：取得到值就进它指着的那一项，取不到值的报认不出
    double("D185", (T_INDEX_ENTER, T_INDEX_ENTER_OFF), "G89"),
    double("D186", (T_INDEX_UNK, T_INDEX_UNK_OFF), "G90"),
    # 解构出来的那一项
    double("D187", (T_DEF_BIND, T_DEF_BIND_OFF), "G13"),  # 数组
    double("D188", (T_DESTRUCT, T_DESTRUCT_ALL_OFF), "G15"),  # 对象
    # 属性里的函数进去查
    double("D189", (T_FN_LITERAL, T_FN_LITERAL_OFF), "G23"),  # 现写的函数
    double("D190", (T_FN_LITERAL, T_FN_LITERAL_OFF), "G24"),  # 属性名不是 on 开头
    double("D191", (T_ENTER_ID, T_ENTER_ID_OFF), "G25"),  # 引用的本文件的函数
    # 在标签上写 color
    double("D192", (T_COLOR_ATTR, T_COLOR_ATTR_OFF), "G61"),
    # 外层组件是类组件，别的方法里造元素
    double("D193", (T_MAKERS_OUTER, T_MAKERS_OUTER_OFF), "G94"),
    # ── 第十三轮：第六版用例的新规矩（第三位评审者续审的必改两条和建议），每个「要报」的规矩配双变异体——弄瞎那一行，漏网样本就该通过 ──
    # 根节点类名经 += 接上去的
    double("D194", (T_APPEND_COLLECT, T_APPEND_COLLECT_OFF), "E24"),  # 不收集 +=：拼上去的 opacity-60 看不见
    double("D195", (T_APPEND_LOOP, T_APPEND_LOOP_OFF), "E24"),  # 收集了也不跟着取
    double("D196", (T_APPEND_LOOP, T_APPEND_LOOP_OFF), "L20"),  # 接上去的是三元，同上
    double("D197", (T_APPEND_TAIL, T_APPEND_TAIL_OFF), "L21"),  # 取了、当它是空串（接上去的是本文件的常量）
    # 根节点上展开属性
    double("D198", (T_ROOT_SPREAD, T_ROOT_SPREAD_OFF), "E26"),
    # 名字是 on 开头的渲染属性（本文件组件的定义里当值用了才进去查）
    double("D199", (T_RENDERPROP_ANSWER, T_RENDERPROP_ANSWER_OFF), "E27"),  # 一律不当渲染属性：和第五版一样不进去查
    double("D200", (T_READS_BOUND, T_READS_BOUND_OFF), "E27"),  # 解构出来的名字不算用到
    double("D201", (T_READS_COLLECT, T_READS_COLLECT_OFF), "L86"),  # 各处解构出来换了名字的不记：函数体里从 props 上解构出来换了名字的不算用到
    double("D216", (T_READS_ESCAPE, T_READS_ESCAPE_OFF), "L93"),  # 整个交出去的不算：Object.values(props) 里取出来调用的不算用到
    double("D218", (T_READS_ESCAPE, T_READS_ESCAPE_OFF), "L94"),  # 下标不是写着的字符串的不算：props[key] 不算用到
    # L92（<Inner {...props} />）、L95（<Inner {...rest} />）不配：提示条里面的展开属性本身就报认不出，弄瞎了也红
    double("D217", (T_READS_REST, T_READS_REST_OFF), "L99"),  # 留着余下的不算：{ title, ...rest } 按下标取出来调用的不算用到
    double("D202", (T_READS_KEY, T_READS_KEY_OFF), "L88"),  # 下标是写着的字符串的不算用到（props["onEmpty"]）
    double("D203", (T_READS_RENAME, T_READS_RENAME_OFF), "L66"),  # 换了名字的不认
    double("D204", (T_HANDLER, T_HANDLER_V5), "E27"),  # 判是渲染属性了、进属性时照旧当事件处理跳过
    double("D205", (T_HANDLER, T_HANDLER_V5), "L05"),  # 同上（属性里写的是本文件函数的名字）
    double("D206", (T_HANDLER, T_HANDLER_V5), "L06"),  # 同上（没解构的 props.onEmpty）
    # SVG 的字，fill、stroke 写在样式表的类里
    double("D207", (T_PAINTRULES_PUSH, T_PAINTRULES_PUSH_OFF), "E28"),
    double("D208", (T_PAINT_INHERIT, T_PAINT_INHERIT_OFF), "L63"),  # 外面一层 div 带着的类不算
    double("D209", (T_PAINTRULES_PROPS, T_PAINTRULES_PROPS_OFF), "L10"),  # 只看 fill，stroke 不看
    # 滤镜的参数
    double("D210", (T_FILTERDIMS_RATIO, T_FILTERDIMS_RATIO_OFF), "L35"),  # 认出参数就不看数：contrast(0.92) 当成没变
    double("D211", (T_FILTERDIMS_UNKNOWN, T_FILTERDIMS_UNKNOWN_OFF), "L40"),  # 不认识的函数不拦：custom(0) 的 0 当成没变
    double("D212", (T_FILTERDIMS_DEFAULT, T_FILTERDIMS_DEFAULT_OFF), "L31"),  # 不写参数按 1：grayscale() 当成没变
    # 数组下标越界、这一项空着的
    double("D213", (T_INDEX_RANGE, T_INDEX_RANGE_OFF), "L77"),
    double("D214", (T_INDEX_RANGE, T_INDEX_RANGE_OFF), "L15"),
    # 图标位置里经空片包字
    double("D215", (T_KEEPER_FRAGMENT, T_KEEPER_FRAGMENT_OFF), "E36"),
    # ── 第十四轮：第七版用例的新规矩，每个「要报」的规矩配双变异体——弄瞎那一行，漏网样本就该通过 ──
    # 事件处理一层层往下算
    double("D219", (T7_HANDLER_ANY, T7_HANDLER_ANY_OFF), "S039"),  # 名字在它自己以外的地方只要用到过就当事件处理用的：渲染的路上也调到的那个函数里用 onDone 就漏了
    double("D220", (T7_DEEPER_NESTED, T7_DEEPER_NESTED_OFF), "S047"),  # 往深一层解构的不当它读了
    # += 只算绑在同一处的
    double("D221", (T7_APPEND_BINDING, T7_APPEND_BINDING_ALL), "S051"),  # += 一律不接：组件里声明的 let 变量上接 opacity-60 看不见
    double("D222", (T7_APPEND_BINDING, T7_APPEND_BINDING_ALL), "RC08"),  # 同上（组件参数 className 上 +=；第三位评审者的必改 3）
    # SVG 的字上写透明度属性
    double("D223", (T7_SVGFAINT_PUSH, T7_SVGFAINT_PUSH_OFF), "S017"),  # 透明度小于 1 的不报
    double("D224", (T7_SVGFAINT_NAMES, T7_SVGFAINT_NAMES_OFF), "S016"),  # 只认 opacity，fill-opacity 不认
    double("D225", (T7_SVGFAINT_UNKNOWN, T7_SVGFAINT_UNKNOWN_OFF), "S024"),  # 取不到值的不报认不出
    # 按标签选到 SVG 画的字的规则
    double("D226", (T7_TAGRULE_PUSH, T7_TAGRULE_PUSH_OFF), "S006"),  # 不带上下文、只按标签选的 text { fill } 不报
    double("D226b", (T7_TAGRULE_PUSH, T7_TAGRULE_PUSH_OFF), "RC10"),  # 同上（第三位评审者的建议 1）
    # hue-rotate 转整数圈
    double("D227", (T7_HUETURNS, T7_HUETURNS_ALL), "S144"),  # hue-rotate 写了就算不变：hue-rotate-[180deg] 漏了
    # 工具类里给 SVG 的字设 fill、stroke 的
    double("D228", (T7_PAINTUTIL_PROP, T7_PAINTUTIL_PROP_OFF), "S137"),  # [fill:…] 不算字的颜色
    double("D229", (T7_PAINTUTIL_CLASS, T7_PAINTUTIL_CLASS_OFF), "S136"),  # fill- 开头的工具类不算字的颜色
    # 滤镜工具类
    double("D230", (T7_FILTERUTIL_BARE, T7_FILTERUTIL_BARE_OFF), "S074"),  # 不带数字的 blur 什么都不设
    double("D231", (T7_FILTERUTIL_BARE, T7_FILTERUTIL_BARE_OFF), "S079"),  # 不带数字的 grayscale 什么都不设
    double("D232", (T7_FILTERUTIL_PUSH, T7_FILTERUTIL_PUSH_OFF), "S072"),  # 滤镜工具类不算透明度
    # 方括号里直接写属性
    double("D233", (T7_ARBITRARY_OPACITY, T7_ARBITRARY_OPACITY_OFF), "S098"),  # [opacity:.5] 不算
    double("D234", (T7_ARBITRARY_FILLOP, T7_ARBITRARY_FILLOP_OFF), "S060"),  # [fill-opacity:0.5] 不算
    double("D235", (T7_ARBITRARY_ANIM, T7_ARBITRARY_ANIM_OFF), "S100"),  # [animation:fade 1s] 不算
    double("D236", (T7_ARBITRARY_ANIM, T7_ARBITRARY_ANIM_OFF), "S150"),  # [animation-name:fade] 不算
    double("D237", (T7_ARBITRARY_ANIM, T7_ARBITRARY_ANIM_OFF), "S151"),  # [mask-image:…] 不算
    # 动画工具类
    double("D238", (T7_ANIMATE, T7_ANIMATE_OFF), "S083"),  # animate-pulse 不算
    double("D239", (T7_ANIMATE, T7_ANIMATE_OFF), "S084"),  # animate-ping 不算
    double("D240", (T7_ANIMATE, T7_ANIMATE_OFF), "S149"),  # 主题里自定义的 animate-fade-in 不算
    # 样式表规则里的 fill-opacity、stroke-opacity、动画、蒙版
    double("D241", (T7_DIMRULE_FILLOP_SVG, T7_DIMRULE_FILLOP_OFF), "S003"),  # fill-opacity 一律不算
    double("D242", (T7_DIMRULE_STROKEOP_SVG, T7_DIMRULE_STROKEOP_OFF), "S221"),  # stroke-opacity 一律不算
    double("D243", (T7_DIMRULE_ANIM, T7_DIMRULE_ANIM_OFF), "S116"),  # animation 不算
    double("D244", (T7_DIMRULE_ANIM, T7_DIMRULE_ANIM_OFF), "S195"),  # animation-name 不算
    double("D245", (T7_DIMRULE_ANIM, T7_DIMRULE_ANIM_OFF), "S197"),  # 里面元素带着的类里 animation 不算
    double("D246", (T7_DIMRULE_MASK, T7_DIMRULE_MASK_OFF), "S192"),  # mask-image 不算
    # SVG 的字一路带着的类
    double("D247", (T7_TEXTCLASSES_DIM, T7_TEXTCLASSES_DIM_OFF), "S003"),  # 字带着的类的样式表规则里 fill-opacity 不算
    double("D248", (T7_TEXTCLASSES_PUSH, T7_TEXTCLASSES_PUSH_OFF), "S171"),  # 同一个定义里外面几层带着的类不记：那一层的 fill-opacity 看不见
    double("D249", (T7_CARRY_PUSH, T7_CARRY_PUSH_OFF), "S154"),  # 进定义时不把引用处外面带着的类带下去
    double("D250", (T7_CARRY_MARK, T7_CARRY_MARK_OFF), "S162"),  # 画着字的定义不记：第二处引用外面带着的类看不见
    double("D251", (T7_CARRY_AGAIN_CLS, T7_CARRY_AGAIN_CLS_OFF), "S162"),  # 同上（记了、第二处不用）
    double("D252", (T7_CARRY_AGAIN_UTIL, T7_CARRY_AGAIN_UTIL_OFF), "S179"),  # 同上（工具类那一段）
    double("D253", (T7_TEXTOUT_PUSH, T7_TEXTOUT_PUSH_OFF), "S176"),  # 带下去的那几层的工具类不查
    double("D254", (T7_TEXTOUT_PAINT, T7_TEXTOUT_PAINT_OFF), "S176"),  # 同上（查了、不报）
    double("D255", (T7_TEXTOUT_FAINT, T7_TEXTOUT_FAINT_OFF), "S177"),  # 同上（[fill-opacity:0.45] 那一句）
    double("D256", (T7_ROOTCLASSES_PUSH, T7_ROOTCLASSES_PUSH_OFF), "S203"),  # 提示条根节点带着的类不算字一路带着的
    # 包着提示条的组件带的 fill、字的透明度
    double("D257", (T7_OUTER_PAINT, T7_OUTER_PAINT_OFF), "S185"),  # 记了、不报
    double("D258", (T7_OUTERPAINT_COLLECT, T7_OUTERPAINT_COLLECT_OFF), "S185"),  # fill、stroke 工具类不记
    double("D259", (T7_OUTER_FAINT, T7_OUTER_FAINT_OFF), "S187"),  # 记了、不报（字的透明度）
    double("D260", (T7_OUTERFAINT_COLLECT, T7_OUTERFAINT_COLLECT_OFF), "S187"),  # [fill-opacity:0.5] 不记
    double("D261", (T7_OUTER_RULE, T7_OUTER_RULE_OFF), "S189"),  # 它带着的类，样式表里设了 fill 的不算
    double("D262", (T_PAINTRULES_PUSH, T_PAINTRULES_PUSH_OFF), "S205"),  # 根节点的规则里 fill（提示条里有 SVG 画的字时）
    # ── 第十五轮：第八版用例的新规矩，每个「要报」的规矩配双变异体——弄瞎那一行，漏网样本就该通过 ──
    # 包着字的：字是里面用到的本文件组件、常量、函数渲染出来的
    double("D263", (T8_SVGTEXTWITHIN, T8_SVGTEXTWITHIN_OFF), "S231"),  # 包着字的只认自己 JSX 里写字的：g 的 fill 属性包着 DraftHint 画的字，看不见了
    double("D264", (T8_SVGHERE, T8_SVGHERE_OFF), "S245"),  # 不看「引用处在 svg 里面带进来的」：WrapDim 定义里的 g 不在 svg 里，它带的 fillOpacity 看不见
    double("D265", (T8_SVGPATH_PUSH, T8_SVGPATH_PUSH_OFF), "S245"),  # 进定义时不把「在不在 svg 里面」带下去：同上
    double("D266", (T8_FROMINSVG_USE, T8_FROMINSVG_USE_OFF), "S245"),  # 引用处在 svg 里面不算：同上
    double("D267", (T8_FROMINSVG_USE, T8_FROMINSVG_CARRY), "S311"),  # 外面带进来的 svg 不接着带：OuterW 在 svg 里用到、它里面再用到 WrapDim，隔了一层就看不见
    double("D268", (T8_DRAW_SEED, T8_DRAW_SEED_OFF), "S231"),  # 定义的 JSX 里有 text 的不算画着字的定义：DraftHint 不算，g 的 fill 看不见
    double("D269", (T8_DRAW_USERS, T8_DRAW_USERS_OFF), "S244"),  # 不记「谁用到谁」：WrapG 用到画字的 TextC，传不出去
    double("D270", (T8_DRAW_PROP, T8_DRAW_PROP_OFF), "S244"),  # 画着字这件事不往外传：同上
    double("D271", (T8_HANDLERONLY_RENDERPROP, T8_HANDLERONLY_RENDERPROP_OFF), "S242"),  # 挂在本文件组件上的渲染属性也当成事件处理：NoteG 的 onDone 里画的字看不见
    # referencedName 整行弄瞎（按元素认的那一支、按标识符认的那一支各自弄瞎都看不出：<DraftHint /> 的标签名也是个标识符，会走到标识符那一支）
    double("D272", (T8_REFNAME, T8_REFNAME_OFF), "S231"),  # 本文件的组件（<DraftHint />）这个引用不认：g 的 fill 看不见
    double("D273", (T8_REFNAME, T8_REFNAME_OFF), "S238"),  # 写着本文件名字的标识符（{HINT_EL}）不认：g 的 fill 看不见
    double("D274", (T8_DRAWSHERE, T8_DRAWSHERE_OFF), "S355"),  # 字写在自己 JSX 里面的那一层带的 fill- 工具类不在这儿报：g 带 fill-[#67c23a]、里面是 text，看不见
    # 带着 svg 进定义（enteredInSvg.add 那一行不配对：弄瞎它只多走重复的路，结果不变）
    double("D275", (T8_ENTER_RECHECK, T8_ENTER_RECHECK_OFF), "S304"),  # 进过的定义直接回去：先在 div 里用过的 WrapDim，后来在 svg 里用到时不带着 svg 再进一遍
    # 标签上的 filter、mask 属性
    double("D276", (T8_ATTR_LOOP, T8_ATTR_LOOP_OFF), "S274"),  # 标签上的 filter、mask 属性不查
    double("D277", (T8_ATTR_UNKNOWN, T8_ATTR_UNKNOWN_OFF), "S278"),  # 取不到值的不报认不出
    # 类组件的构造器
    double("D278", (T8_CTOR, T8_CTOR_OFF), "RD05"),  # 构造器不算「组件的那个函数」：构造器里解构的余项看不见（第三位评审者的必改 2）
    double("D279", (T8_CTOR_USE, T8_CTOR_USE_OFF), "RD28"),  # 构造器的参数不算组件的那个参数：同上（构造器参数上的解构）
    # 事件处理用的函数：换名字、取绑定副本交给别处用的——这几条是「要报」的方向：弄瞎了，渲染的路上用到的函数被当成只在事件处理里用，它里面用 on… 画的字不查
    # （配的样本 S360–S363 是补的：原名另有一处只在事件处理里。这个函数在定义里「外面用到」的地方一处都没有的，照样不算事件处理用的，弄瞎了也看不出）
    double("D280", (T8_WRITTENHERE, T8_WRITTENHERE_ANYOP), "S298"),  # 比较运算的左边也当成赋值号左边：{go === undefined} 里的 go 不算用到，渲染的路上用到的函数被当成事件处理用的
    double("D281", (T8_REBINDING, T8_REBINDING_ANY), "S362"),  # 取绑定副本的那一处一概不算用到：绑到别的属性上的（this.aa = this.bb.bind(this)）也当成事件处理用的
    double("D282", (T8_ALIAS_SRC_IDENT, T8_ALIAS_SRC_IDENT_OFF), "S360"),  # 等号右边是标识符的不当作换名字：const g = go 的 g 不算 go 的名字，{g()} 看不见
    double("D283", (T8_ALIAS_SRC_BIND, T8_ALIAS_SRC_BIND_OFF), "S361"),  # 等号右边是取绑定副本的调用的不当作换名字：const bound = go.bind(this) 的 bound 不算 go 的名字
    double("D284", (T8_ALIAS_USE, T8_ALIAS_USE_OFF), "S360"),  # 换名字的几处不并进这个函数的名字：同 D282
    double("D285", (T8_ALIAS_GREW, T8_ALIAS_GREW_OFF), "S363"),  # 换名字只算一轮：别名套别名、里层的写在前面的，{view()} 看不见
    double("D286", (T8_NAMES_ALL, T8_NAMES_ALL_OFF), "S360"),  # 只拿原名找用到的地方：换了名字以后的 {g()} 看不见
    # 样式表里的先后、-webkit- 前缀
    double("D287", (T8_ANIM_WEBKIT, T8_ANIM_WEBKIT_OFF), "S254"),  # 样式表里 -webkit-animation 不认
    double("D288", (T8_MASK_WEBKIT, T8_MASK_WEBKIT_OFF), "S256"),  # 样式表里 -webkit-mask-image 不认
    double("D289", (T8_ANIM_WEBKIT, T8_ANIM_FIRST), "RD17"),  # 动画取先写的那个：animation-name: none 在前、animation: fade 在后，漏了（第三位评审者的建议 2）
    double("D290", (T8_MASK_WEBKIT, T8_MASK_FIRST), "S260"),  # 蒙版取先写的那个：mask: none 在前、mask-image 渐变在后，漏了
    double("D291", (T8_FILTER_WEBKIT, T8_FILTER_WEBKIT_OFF), "S262"),  # 样式表里 -webkit-filter 不认
    # 工具类：方括号属性、animate-[…]
    double("D292", (T8_UTIL_LOWERCASE, T8_UTIL_LOWERCASE_OFF), "S348"),  # 方括号属性的属性名不转小写：[-WEBKIT-mask-image:…] 漏了
    double("D293", (T8_UTIL_WEBKITFILTER, T8_UTIL_WEBKITFILTER_OFF), "S339"),  # 方括号属性里带 -webkit- 前缀的滤镜不认（第三位评审者第五轮的建议 1）
    double("D294", (T8_UTIL_WEBKITANIM, T8_UTIL_WEBKITANIM_OFF), "RD26"),  # 方括号属性里带 -webkit- 前缀的动画、蒙版不认
    double("D295", (T8_ANIMATE_BRACKET_NONE, T8_ANIMATE_BRACKET_ALL), "S269"),  # animate-[…] 方括号里写的一概不算：animate-[fade_1s_ease-in-out] 漏了
    # 样式表里带 !important 的先后（lastOf 那个条件三处：头一条、后写的带 !important、前一条不带 !important——各配对各的样本）
    double("D296", (T8_LASTOF_IMPORTANT, T8_LASTOF_IMPORTANT2), "S366"),  # 后写的带 !important 的压不过前面带 !important 的：animation-name: none !important 在前、animation: fade 1s !important 在后，漏了
    # ── 第十六轮：定稿全量自查挑出两处多报以后改的那一行。「提示条里面的元素带着的类」这一路是第七版加的，此前没配过双变异体，这里补上 ──
    double("D297", (T9_ICON_DIM, T9_INNER_NONE), "S001"),  # 里面的元素带着的类一个也不记：小字自己带着的类在样式表里设透明度，看不见了
    double("D298", (T9_INNER_DIM, T9_INNER_DIM_OFF), "S001"),  # 不按「里面的元素带着的类」查样式表：同上
    double("D299", (T9_ICON_DIM, T9_INNER_NONE), "S373"),  # 例外写过头了（短标题的类也不记）：短标题的类在样式表里设透明度，看不见了
    # ── 第十七轮（v8j 修第八轮必改 1）：iconKeeperWrapsText 新加的自闭合组件与属性检查各配双变异体 ──
    double("D300", (T9_CONTENT_ATTR, T9_CONTENT_ATTR_OFF), "RH24"),  # 不在 element 判定前查 children/dangerouslySetInnerHTML：自闭合 children="提示" 漏网
    double("D301", (T9_CONTENT_ATTR, T9_CONTENT_ATTR_OFF), "S392"),  # 同上：自闭合 dangerouslySetInnerHTML 漏网
    double("D302", (T9_CHILD_ATTR, T9_CHILD_ATTR_OFF), "S393"),  # 自闭合子节点不查 children 属性：<span children="提示" /> 漏网
    double("D303", (T9_CHILD_PROP, T9_CHILD_PROP_OFF), "S390"),  # 自闭合子节点不查属性访问组件：<UI.Txt /> 漏网
    double("D304", (T9_CHILD_DEF, T9_CHILD_DEF_OFF), "RH01"),  # 自闭合子节点不查本文件定义：<IcoTxt /> + .b-alert-ico { opacity } 漏网
    double("D305", (T9_CHILD_DEF, T9_CHILD_DEF_OFF), "S391"),  # 同上：Icon 三元里一支换成本文件渲染文字的组件漏网
    # ── 第十八轮（v8k 修第九轮必改 1）：CallExpression 回退 fromReturn 与类成员 this.xxx() ──
    double("D306", (T9_CALL_RET, T9_CALL_RET_OFF), "RI14"),  # CallExpression 不回退 fromReturn：return String(p.n) 漏网
    ("D307", [(TEST, T9_CALL_THIS, T9_CALL_THIS_OFF), (TEST, T9_CALL_RET, T9_CALL_RET_OFF)] + source_of("RI26"), None, None, 等价),  # 类组件 this.t() 解析与 fromReturn 回退都拿掉：A16 漏网
]


# ── J：反证——把用例里让某个对照样本通过的那一行弄瞎（改 TEST 里的原文），同时做同一个源码改动，样本就应当红 ──
# 「要报」的规矩从反面证——弄瞎它，漏网样本就该通过——那是 D 组的双变异体。证明「不报」靠的是这一行规矩，不是碰巧；这些行以后被人删了、改了，这里先红（改不动）
REVERSE = [
    ("J01", [(TEST, T_HANDLER, T_HANDLER_OFF)] + source_of("G16"), None, None, K_COL),  # 事件处理的属性整个不进去查：弄瞎它，onClick 里现写的函数里的元素就被当成提示条里的
    ("J02", [(TEST, T_HOLD_ATTR, T_HOLD_ATTR_OFF), (TEST, T_HOLD_EXPR, T_HOLD_EXPR_OFF)] + source_of("G16"), None, None, K_COL),  # 属性值算直接写在属性里（属性本身、属性值那一个节点两行各拦一道，一起弄瞎）：弄瞎它，onClick 里现写的函数里的元素就漏进来
    ("J03", [(TEST, T_HOLD_ATTR, T_HOLD_ATTR_OFF), (TEST, T_HOLD_EXPR, T_HOLD_EXPR_OFF)] + source_of("G21"), None, None, K_COL),  # 同上：onClick 里直接写的元素就漏进来
    ("J04", [(TEST, T_OPAQUE, T_OPAQUE_OFF)] + source_of("G27"), None, None, K_DIM),  # 透明度等于不变的不算（外面一层）：弄瞎它，opacity-100 就被当成变淡
    ("J05", [(TEST, T_OPAQUE, T_OPAQUE_OFF)] + source_of("G12"), None, None, K_DIM),  # 透明度等于不变的不算（根节点）：弄瞎它，根节点上的 opacity-100 就被当成变淡
    ("J06", [(TEST, T_COLOR_ATTR, T_HOST_OFF)] + source_of("G60"), None, None, K_UNK),  # color 属性只认小写标签名：弄瞎它，组件的 color 属性又被当成在标签上写颜色
    ("J07", [(TEST, T_DESTRUCT, T_DESTRUCT_OFF)] + source_of("G14"), None, None, K_COL),  # 解构对着字面量按项对：弄瞎它，解构又把同对象里带色的那一项拖进来
    ("J08", [(TEST, T_MAKERS, T_MAKERS_OFF), (TEST, T_HANDLER, T_HANDLER_OFF)] + source_of("G22"), None, None, K_UNK),  # 造元素的调用只认 React 的、事件处理里的不查（两行各管一路，一起弄瞎）：弄瞎它，document.createElement 又被当成造元素
    ("J09", [(TEST, T_PLUS, T_PLUS_OFF)] + source_of("G67"), None, None, K_UNK),  # 类名认字面量用加号拼的：弄瞎它，又报认不出
    ("J10", [(TEST, T_MAKERSIN, T_MAKERSIN_OFF)] + source_of("G84"), None, None, K_UNK),  # 外层组件定义里事件处理中的造元素不算：弄瞎它，又报认不出
    ("J11", [(TEST, T_INDEX, T_INDEX_OFF)] + source_of("G88"), None, None, K_COL),  # 下标取得到值就进它指着的那一项：弄瞎它，又进整个对象、把带色的那一项拖进来
    ("J12", [(TEST, T_ENVELOPE, T_ENVELOPE_ALL)] + source_of("G70"), None, None, K_DIM),  # 外层组件里只查包着 children 的那几层：弄瞎它（整棵树都查），并排的按钮也被当成包着提示条的
    ("J13", [(TEST, T_KEEPER_SKIP, T_KEEPER_SKIP_OFF)] + source_of("G46"), None, None, K_DIMRULE),  # 图标和短标题保留色调色、样式表规则不管它们：弄瞎它，图标的透明度就被当成让里面的字变淡
    ("J14", [(TEST, T_DIM_OPAQUE, T_DIM_OPAQUE_OFF)] + source_of("G43"), None, None, K_DIMRULE),  # 样式表里的透明度等于没变的、滤镜等于没有的不算：弄瞎它，opacity: 1 也被当成变淡
    ("J15", [(TEST, T_CURRENT, T_CURRENT_OFF)] + source_of("G51"), None, None, K_COL),  # SVG 的字 fill 跟着外面用的（currentColor）不算：弄瞎它，currentColor 也被当成自己设了颜色
    ("J16", [(TEST, T_PAINT_CURRENT, T_PAINT_CURRENT_OFF)] + source_of("G57"), None, None, K_COL),  # fill-current 工具类同理：弄瞎它就被当成自己设了颜色
    ("J17", [(TEST, T_SVG, T_SVG_ALL)] + source_of("G59"), None, None, K_COL),  # 只有画的字才看 fill、stroke：弄瞎它（什么 SVG 元素都看），路径的 fill 也被当成字的颜色
    ("J18", [(TEST, T_KEEPER, T_KEEPER_ALL)] + source_of("G64"), None, None, K_KEEP),  # 图标位置包着字才算（只有图标、注释不算）：弄瞎它，只有图标也被当成包着字
    ("J19", [(TEST, T_ROOT_IMPORTANT, T_ROOT_IMPORTANT_OFF)] + source_of("G09"), None, None, K_COL),  # 根节点只认带 ! 的文字颜色工具类：弄瞎它，不带 ! 的也被当成改了文字颜色
    ("J20", [(TEST, T_HANDLER_NAMED, T_HANDLER_NAMED_OFF)] + source_of("G91"), None, None, K_UNK),  # 事件处理用的函数认到类的方法：弄瞎它（只认 const 定义的、function 声明的），方法里造元素又报认不出
    ("J21", [(TEST, T7_FNNAME_PROP, T7_FNNAME_PROP_OFF)] + source_of("G92"), None, None, K_UNK),  # 事件处理用的函数认到类属性写的箭头函数：弄瞎它，又报认不出（第十四轮起这一处和类的方法分在两行，各配各的）
    ("J22", [(TEST, T_HANDLER_THIS, T_HANDLER_THIS_OFF)] + source_of("G91"), None, None, K_UNK),  # 事件处理属性里写着的名字认到 this.××：弄瞎它，又报认不出
    ("J23", [(TEST, T_ENVELOPE, T_ENVELOPE_ALL)] + source_of("E05"), None, None, K_DIMOUTER),  # 第三位评审者的 F3b（外层组件里，事件处理用的那个函数里造元素，并排一个自带颜色的按钮）：同 J12，并排的按钮不查——查了，样式表里它那个类的透明度规则就跟着报
    ("J24", [(TEST, T_DESTRUCT, T_DESTRUCT_OFF)] + source_of("E07"), None, None, K_COL),  # 第三位评审者的 F1（解构把同对象里别处用的带色节点拖进来）：同 J07
    ("J25", [(TEST, T_OPAQUE, T_OPAQUE_OFF)] + source_of("E11"), None, None, K_DIM),  # 第三位评审者的 F5（外面一层 opacity-100）：同 J04
    ("J26", [(TEST, T_COLOR_ATTR, T_HOST_OFF)] + source_of("E12"), None, None, K_UNK),  # 第三位评审者的 F8（组件的属性叫 color）：同 J06
    ("J27", [(TEST, T_PLUS, T_PLUS_OFF)] + source_of("E13"), None, None, K_UNK),  # 第三位评审者的 C1（类名是两个字面量用加号拼的）：同 J09
    # ── 第十三轮：第六版新规矩的「不报」从反面证——弄瞎让对照样本通过的那一行，对照样本就应当红 ──
    ("J28", [(TEST, T_ENUM_MEMBER, T_ENUM_MEMBER_OFF)] + source_of("E35"), None, None, K_UNK),  # 枚举成员的值认得：弄瞎它，又报认不出
    ("J29", [(TEST, T_DIM_OPAQUE, T_DIM_OPAQUE_OFF)] + source_of("E29"), None, None, K_DIMRULE),  # 样式表里的滤镜等于没有的不算：弄瞎它，drop-shadow(…) 也被当成变淡
    ("J30", [(TEST, T_DIM_OPAQUE, T_DIM_OPAQUE_OFF)] + source_of("E30"), None, None, K_DIMRULE),  # 同上，blur(0)
    ("J31", [(TEST, T_DIM_OPAQUE, T_DIMRULE_ANYFILTER)] + source_of("E29"), None, None, K_DIMRULE),  # 同上（弄瞎成第五版：滤镜写了就算）
    ("J32", [(TEST, T_DIM_OPAQUE, T_DIMRULE_ANYFILTER)] + source_of("E30"), None, None, K_DIMRULE),
    ("J33", [(TEST, T_RATIOOF_ZERO, T_RATIOOF_ZERO_OFF)] + source_of("S367"), None, None, K_DIMRULE),  # 参数是 0 的、单位认不出也算没变：弄瞎它，blur(0em) 被当成变了（原配 L33 的 hue-rotate(0deg) 走的是整数圈那一段，不经过这一行——第七版起过时，第十五轮改配）
    ("J34", [(TEST, T_RATIOOF_PCT, T_RATIOOF_PCT_OFF)] + source_of("L29"), None, None, K_DIMRULE),  # 带 % 的按百分比认：弄瞎它，contrast(100%) 被当成变了
    ("J35", [(TEST, T_FILTERDIMS_ALL, T_FILTERDIMS_ALL_OFF)] + source_of("E29"), None, None, K_DIMRULE),  # 滤镜一律算变淡：drop-shadow(…) 也红
    ("J36", [(TEST, T_FILTERDIMS_ALL, T_FILTERDIMS_ALL_OFF)] + source_of("E30"), None, None, K_DIMRULE),
    ("J37", [(TEST, T_FILTER_SPACE, T_FILTER_SPACE_OFF)] + source_of("L52"), None, None, K_DIM),  # 工具类里的下划线换回空格：弄瞎它，[filter:opacity(1)_blur(0)] 被当成变淡（drop-shadow 不看参数，L50 配不上）
    ("J38", [(TEST, T_PAINTRULES_SELECT, T_PAINTRULES_SELECT_OFF)] + source_of("L60"), None, None, K_COL + [(TH6, A, "给它设了 fill、stroke")]),  # 规则的选择器里得有字带着的类：弄瞎它，别的类的规则也被算到字头上
    ("J39", [(TEST, T_PAINTRULES_CURRENT, T_PAINTRULES_CURRENT_OFF)] + source_of("L08"), None, None, K_COL),  # 样式表里 fill: currentColor 不算：弄瞎它，也被当成自己设了颜色
    ("J40", [(TEST, T_PAINTRULES_NOTHING, T_PAINTRULES_NOTHING_OFF)] + source_of("L53"), None, None, K_COL),  # 样式表里 fill: none 不算：同上
    ("J41", [(TEST, T_READS_BOUND, T_READS_BOUND_ALL)] + source_of("L73"), None, None, K_COL),  # 事件处理用的函数里才调用的不算用到：弄瞎它，onToggle 被当成渲染属性
    ("J42", [(TEST, T_READS_KEY, T_READS_KEY_ALL)] + source_of("L98"), None, None, K_COL),  # 同上（下标是写着的字符串、只在自己的点击处理里：props["onClose"]）
    ("J44", [(TEST, T_READS_ESCAPE, T_READS_ESCAPE_ALL)] + source_of("L97"), None, None, K_COL),  # 同上（整个 props 交出去只在自己的点击处理里：Object.values(props)）
    ("J43", [(TEST, T_INDEX_NUM, T_INDEX_NUM_OFF)] + source_of("E33"), None, None, K_UNK),  # 数组按数字下标取一项：弄瞎它，又报认不出
    # ── 第十四轮：第七版新规矩的「不报」从反面证——弄瞎让对照样本通过的那一行，对照样本就应当红 ──
    ("J45", [(TEST, T7_HANDLER_ADD, T7_HANDLER_ADD_OFF)] + source_of("S038"), None, None, K_COL),  # 事件处理用的函数一层层往下算：弄瞎它，链上的 fire 被当成渲染的路上用到的
    ("J46", [(TEST, T7_HANDLER_ADD, T7_HANDLER_ADD_OFF)] + source_of("S273"), None, None, K_COL),  # 同上：被调的那个定义写在前面的链（deep 在前、top 在后）只算一轮就看不出 deep 也是事件处理用的（原配 RC05 一轮就够，弄瞎了照样过——第十五轮改配）
    ("J47", [(TEST, T7_HANDLER_DECLNAME, T7_HANDLER_DECLNAME_OFF)] + source_of("S036"), None, None, K_COL),  # 声明的名字不算用到：弄瞎它，const go = … 的 go 被当成渲染的路上用到
    ("J48", [(TEST, T7_FNNAME_CALLARG, T7_FNNAME_CALLARG_OFF)] + source_of("S036"), None, None, K_COL),  # 隔着调用的括号认函数名：弄瞎它，useCallback 里包着的取不到名字
    ("J49", [(TEST, T7_FNNAME_VAR, T7_FNNAME_VAR_OFF)] + source_of("S036"), None, None, K_COL),  # const 定义的取不到名字
    ("J50", [(TEST, T7_FNNAME_OBJPROP, T7_FNNAME_OBJPROP_OFF)] + source_of("S209"), None, None, K_COL),  # 对象里的一项取不到名字
    ("J51", [(TEST, T7_REST_PROPS, T7_REST_PROPS_OFF)] + source_of("S043"), None, None, K_COL),  # 解构余项只认从 props 上解构的：弄瞎它，辅助函数参数上的余项又被当成渲染属性
    ("J52", [(TEST, T7_REST_PROPS, T7_REST_PROPS_OFF)] + source_of("RC06"), None, None, K_COL),  # 同上（第三位评审者的必改 2：数组的余项）
    ("J53", [(TEST, T7_REST_PARAM, T7_REST_PARAM_OFF)] + source_of("S043"), None, None, K_COL),  # 是组件那个函数的参数上解构的才算：弄瞎它，别的函数的参数也算
    ("J54", [(TEST, T7_REST_INIT, T7_REST_INIT_OFF)] + source_of("S044"), None, None, K_COL),  # 等号右边是 props 的才算：弄瞎它，从常量对象上解构也算
    ("J55", [(TEST, T7_APPEND_BINDING, T7_APPEND_BINDING_OFF)] + source_of("S049"), None, None, K_UNK),  # += 绑在同一处才接：弄瞎它，别的函数的参数上同名的 += 又被并进来（报认不出）
    ("J56", [(TEST, T7_APPEND_BINDING, T7_APPEND_BINDING_OFF)] + source_of("S050"), None, None, K_DIM),  # 同上（别的函数里自己声明的同名变量；弄瞎以后 opacity-60 被接到提示条根节点上，报的是透明度那一条——第七版起口径变了，第十五轮改指望）
    ("J57", [(TEST, T7_APPEND_BINDING, T7_APPEND_BINDING_OFF)] + source_of("RC07"), None, None, K_UNK),  # 同上（第三位评审者的建议 2）
    ("J58", [(TEST, T_READS_BOUND, T_READS_BOUND_DECL)] + source_of("S210"), None, None, K_COL),  # 找「用到这个名字的地方」时声明里的名字不算：弄瞎它，内层函数的参数名被当成读到
    ("J59", [(TEST, T7_SVGFAINT_OPAQUE, T7_SVGFAINT_OPAQUE_OFF)] + source_of("S211"), None, None, K_DIM),  # SVG 的字上的透明度等于 1 的不算：弄瞎它，opacity="100%" 被当成变淡
    ("J60", [(TEST, T7_SVGFAINT_OPAQUE, T7_SVGFAINT_OPAQUE_OFF)] + source_of("S212"), None, None, K_DIM),  # 同上（fill-opacity="1.0"）
    ("J61", [(TEST, T7_PAINTUTIL_PROP, T7_PAINTUTIL_PROP_NONE)] + source_of("S214"), None, None, K_COL),  # [fill:none] 等于不画的：弄瞎它，也被当成自己设了颜色
    ("J62", [(TEST, T7_PAINTUTIL_PROP, T7_PAINTUTIL_PROP_CURRENT)] + source_of("S215"), None, None, K_COL),  # [fill:currentColor] 跟着外面用的：同上
    ("J63", [(TEST, T7_PAINTUTIL_CLASS, T7_PAINTUTIL_CLASS_KEEP)] + source_of("S216"), None, None, K_COL),  # fill-current 等于继承的：弄瞎它，也被当成自己设了颜色
    ("J64", [(TEST, T7_PAINTUTIL_CLASS, T7_PAINTUTIL_CLASS_KEEP)] + source_of("S217"), None, None, K_COL),  # stroke-inherit：同上
    ("J65", [(TEST, T7_PAINTUTIL_CLASS, T7_PAINTUTIL_CLASS_KEEP)] + source_of("S218"), None, None, K_COL),  # fill-transparent：同上
    ("J66", [(TEST, T7_PAINTUTIL_OPACITY, T7_PAINTUTIL_OPACITY_OFF)] + source_of("S058"), None, None, K_COL),  # fill-opacity-50 不是颜色：弄瞎它，也被当成字的颜色
    ("J67", [(TEST, T7_FILTERUTIL_BARE, T7_FILTERUTIL_BARE_ALL)] + source_of("S230"), None, None, K_DIM),  # 不带数字的 hue-rotate 什么都不设：弄瞎它，也被当成转了
    ("J68", [(TEST, T7_FILTERUTIL_NONE, T7_FILTERUTIL_NONE_OFF)] + source_of("S085"), None, None, K_DIM),  # blur-none 等于不滤：弄瞎它，也被当成变糊
    ("J69", [(TEST, T7_ARBITRARY_OPACITY, T7_ARBITRARY_OPACITY_ALL)] + source_of("S219"), None, None, K_DIM),  # [opacity:1] 等于没变的：弄瞎它，也被当成变淡
    ("J70", [(TEST, T7_ARBITRARY_FILLOP, T7_ARBITRARY_FILLOP_ALL)] + source_of("S135"), None, None, K_DIM),  # [fill-opacity:1] 等于没变的：同上
    ("J71", [(TEST, T7_ARBITRARY_FILLOP, T7_ARBITRARY_FILLOP_ALL)] + source_of("S220"), None, None, K_DIM),  # [stroke-opacity:1]：同上
    ("J72", [(TEST, T7_ARBITRARY_FILLOP, T7_ARBITRARY_FILLOP_SVG)] + source_of("S108"), None, None, K_DIM),  # 只对着 SVG 的字算：弄瞎它，写在 span 上的 [fill-opacity:0.5] 也被当成变淡
    ("J73", [(TEST, T7_ARBITRARY_ANIM, T7_ARBITRARY_ANIM_NONE)] + source_of("S152"), None, None, K_DIM),  # 值是 none 的不算：弄瞎它，[mask:none] 也被当成设了
    ("J74", [(TEST, T7_ANIMATE, T7_ANIMATE_ALL)] + source_of("S148"), None, None, K_DIM),  # animate-none 不动透明度：弄瞎它，也被当成变淡
    ("J75", [(TEST, T7_ANIMATE, T7_ANIMATE_ALL)] + source_of("S095"), None, None, K_DIM),  # animate-spin：同上
    ("J76", [(TEST, T7_ANIMATE, T7_ANIMATE_ALL)] + source_of("S096"), None, None, K_DIM),  # animate-bounce：同上
    ("J77", [(TEST, T7_DIMRULE_FILLOP_SVG, T7_DIMRULE_FILLOP_SVG_OFF)] + source_of("S172"), None, None, K_DIMRULE),  # 样式表里的 fill-opacity 只对着 SVG 的字算：弄瞎它，普通的字带着的类也被当成变淡
    ("J78", [(TEST, T7_DIMRULE_STROKEOP_SVG, T7_DIMRULE_STROKEOP_SVG_OFF)] + source_of("S224"), None, None, K_DIMRULE),  # stroke-opacity：同上
    ("J79", [(TEST, T7_DIMRULE_ANIM_NONE, T7_DIMRULE_ANIM_NONE_OFF)] + source_of("S117"), None, None, K_DIMRULE),  # 动画的值是 none 的不算：弄瞎它，也被当成设了
    ("J80", [(TEST, T7_DIMRULE_ANIM_NONE, T7_DIMRULE_ANIM_NONE_OFF)] + source_of("S196"), None, None, K_DIMRULE),  # animation-name: none：同上
    ("J81", [(TEST, T7_DIMRULE_ANIM_NONE, T7_DIMRULE_ANIM_NONE_OFF)] + source_of("S198"), None, None, K_DIMRULE),  # 里面元素带着的类里 animation: none：同上
    ("J82", [(TEST, T7_DIMRULE_MASK_NONE, T7_DIMRULE_MASK_NONE_OFF)] + source_of("S193"), None, None, K_DIMRULE),  # 蒙版的值是 none 的不算：弄瞎它，也被当成设了
    ("J83", [(TEST, T7_DIMRULE_MASK_NONE, T7_DIMRULE_MASK_NONE_OFF)] + source_of("S194"), None, None, K_DIMRULE),  # mask: none：同上
    ("J84", [(TEST, T7_DIMRULE_FILLOP_OPAQUE, T7_DIMRULE_FILLOP_OPAQUE_OFF)] + source_of("S223"), None, None, K_DIMRULE),  # fill-opacity 等于 1 的不算：弄瞎它，也被当成变淡
    ("J85", [(TEST, T7_DIMRULE_STROKEOP_OPAQUE, T7_DIMRULE_STROKEOP_OPAQUE_OFF)] + source_of("S222"), None, None, K_DIMRULE),  # stroke-opacity 等于 1 的不算：同上
    ("J86", [(TEST, T7_HUETURNS, T7_HUETURNS_OFF)] + source_of("S142"), None, None, K_DIM),  # hue-rotate 转了整数圈的不算：弄瞎它，hue-rotate-360 也被当成变了
    ("J87", [(TEST, T7_HUETURNS, T7_HUETURNS_OFF)] + source_of("RC14"), None, None, K_DIMRULE),  # 同上（样式表里；第三位评审者的建议 3）
    ("J88", [(TEST, T7_ANCESTOR_STOP, T7_ANCESTOR_STOP_OFF)] + source_of("S229"), None, None, K_COL),  # 往外找只到引用处那个元素为止：弄瞎它，调用处上头的 page-container 带的 fill 也被算到字头上
    ("J89", [(TEST, T7_OUTER_GATE, T7_OUTER_GATE_OFF)] + source_of("S186"), None, None, K_COL),  # 包着提示条的组件带的 fill 只在提示条里有 SVG 画的字时才算：弄瞎它，没有 SVG 的字时也报
    ("J90", [(TEST, T7_OUTER_GATE, T7_OUTER_GATE_OFF)] + source_of("S188"), None, None, K_DIM),  # 同上（[fill-opacity:0.5]）
    ("J91", [(TEST, T7_OUTER_GATE, T7_OUTER_GATE_OFF)] + source_of("S190"), None, None, K_COL),  # 同上（样式表里的 fill）
    ("J92", [(TEST, T7_DECLNAME_BINDING, T7_DECLNAME_BINDING_OFF)] + source_of("S228"), None, None, K_DIM),  # 解构出来的名字是声明里的名字：弄瞎它，{ children } 这个参数名被当成渲染它的地方（分不清，全查）
    ("J93", [(TEST, T7_DECLNAME_PARAM, T7_DECLNAME_PARAM_OFF)] + source_of("S227"), None, None, K_DIM),  # 参数的名字是声明里的名字：弄瞎它，children 这个参数被当成渲染它的地方
    ("J94", [(TEST, T7_DECLNAME_NAME, T7_DECLNAME_NAME_OFF)] + source_of("S227"), None, None, K_DIM),  # 得是那一个声明的 name：同上
    ("J95", [(TEST, T7_DECLNAME_PARAM, T7_DECLNAME_VAR)] + source_of("S226"), None, None, K_COL),  # 变量声明的名字是声明里的名字：弄瞎它，内层函数里同名、没人用的变量被当成读到
    ("J96", [(TEST, T7_ENVELOPING_DECLNAME, T7_ENVELOPING_DECLNAME_OFF)] + source_of("S228"), None, None, K_DIM),  # 包着 children 的那几层：解构出来的 children 这个名字不算：弄瞎它，分不清，全查
    # ── 第十五轮：第八版新规矩的「不报」从反面证——弄瞎让对照样本通过的那一行，对照样本就应当红 ──
    ("J97", [(TEST, T8_DRAW_HANDLER, T8_DRAW_HANDLER_OFF)] + source_of("S335"), None, None, K_COL),  # 找画着字的定义时事件处理里用到的不算：弄瞎它，WrapH 被当成画字的，svg 的 fill 属性被报
    ("J98", [(TEST, T8_HANDLERONLY_ATTR, T8_HANDLERONLY_ATTR_OFF)] + source_of("S243"), None, None, K_COL),  # 没有「事件处理的属性」这一说：弄瞎它，g 的事件处理里写的 text 被当成画着字
    ("J99", [(TEST, T8_SVGTEXT_HANDLER, T8_SVGTEXT_HANDLER_OFF)] + source_of("S243"), None, None, K_COL),  # 看这一层里面画没画字时事件处理里写的也算：同上
    ("J100", [(TEST, T8_ATTR_FILTER_NONE, T8_ATTR_FILTER_NONE_OFF)] + source_of("S276"), None, None, K_DIM),  # 标签上的 filter="none" 等于没设：弄瞎它，也被当成变糊
    ("J101", [(TEST, T8_ATTR_MASK_NONE, T8_ATTR_MASK_NONE_OFF)] + source_of("S280"), None, None, K_DIM),  # 标签上的 mask="none" 等于没设：弄瞎它，也被当成设了
    ("J102", [(TEST, T8_FILTERDIMS_NOTHING, T8_FILTERDIMS_NOTHING_OFF)] + source_of("S284"), None, None, K_DIM),  # 方括号里的 [filter:none] 等于没设：弄瞎它，也被当成变糊
    ("J103", [(TEST, T8_SUPER, T8_SUPER_OFF)] + source_of("S250"), None, None, K_COL),  # 原样交给父类的（super(props)）不算取值：弄瞎它，也被当成读了
    ("J104", [(TEST, T8_FNNAME_ASSIGN, T8_FNNAME_ASSIGN_OFF)] + source_of("S288"), None, None, K_COL),  # 赋值号右边直接写的函数按左边的名字叫：弄瞎它，构造器里赋的箭头函数取不到名字
    ("J105", [(TEST, T8_ASSIGNEDNAME_PROP, T8_ASSIGNEDNAME_PROP_OFF)] + source_of("S287"), None, None, K_COL),  # 赋值号左边取属性的也认得名字：弄瞎它，this.handleClick = this.handleClick.bind(this) 不算绑回自己
    ("J106", [(TEST, T8_WRITTENHERE, T8_WRITTENHERE_OFF)] + source_of("S287"), None, None, K_COL),  # 赋值号左边那一处不算用到：弄瞎它，this.handleClick = … 的左边被当成渲染的路上用到
    ("J107", [(TEST, T8_REBINDING, T8_REBINDING_OFF)] + source_of("S287"), None, None, K_COL),  # 取绑定副本的那一处不算用到：弄瞎它，this.handleClick.bind(this) 被当成渲染的路上用到
    ("J108", [(TEST, T8_REBINDING, T8_REBINDING_VAR)] + source_of("S291"), None, None, K_COL),  # 交给新变量的不算：弄瞎它，只认绑回它自己身上的，const bound = go.bind(null) 被当成渲染的路上用到
    ("J109", [(TEST, T8_REBINDING, T8_REBINDING_SELF)] + source_of("S294"), None, None, K_COL),  # 绑回它自己身上的不算：弄瞎它，只认交给新变量的，componentDidMount 里的 bind 被当成渲染的路上用到
    ("J110", [(TEST, T8_ALIASING, T8_ALIASING_OFF)] + source_of("S295"), None, None, K_COL),  # 换名字的等号右边那一处不算用到：弄瞎它，const g = go 的 go 被当成渲染的路上用到
    ("J111", [(TEST, T8_ANIM_WEBKIT, T8_ANIM_FIRST)] + source_of("S257"), None, None, K_DIMRULE),  # 动画取后写的那个：弄瞎成取先写的，animation: fade 在前、animation-name: none 在后也被当成设了动画
    ("J112", [(TEST, T8_MASK_WEBKIT, T8_MASK_FIRST)] + source_of("S261"), None, None, K_DIMRULE),  # 蒙版取后写的那个：弄瞎成取先写的，后写的 none 不算数
    ("J113", [(TEST, T8_LASTOF_IMPORTANT, T8_LASTOF_IMPORTANT_OFF)] + source_of("S257"), None, None, K_DIMRULE),  # 后写的不带 !important 的压过前面不带 !important 的：弄瞎它，animation: fade 1s 在前、animation-name: none 在后也被当成设了动画
    ("J114", [(TEST, T8_UTIL_FILTER_IMPORTANT, T8_UTIL_FILTER_IMPORTANT_OFF)] + source_of("S345"), None, None, K_DIM),  # 方括号里的滤镜先去掉 !important 再判：弄瞎它，[filter:none!important] 也被当成变糊
    ("J115", [(TEST, T8_ANIMATE_BRACKET_NONE, T8_ANIMATE_BRACKET_NONE_OFF)] + source_of("RE09"), None, None, K_DIM),  # animate-[none] 等于没设：弄瞎它，也被当成设了动画（第三位评审者第五轮 A8）
    ("J116", [(TEST, T8_LASTOF_IMPORTANT, T8_LASTOF_IMPORTANT2)] + source_of("S365"), None, None, K_DIMRULE),  # 两条都带 !important 时后写的赢：弄瞎它，animation: fade 1s !important 在前、animation-name: none !important 在后也被当成设了动画
    ("J117", [(TEST, T8_ALIASING, T8_ALIASING_ANY)] + source_of("S287"), None, None, K_COL),  # 只是换个名字的才算、别的不算：弄瞎成哪个标识符都算，构造器里绑回自己的那一处用到的地方一概不算，handleClick 被当成只在事件处理里用
    # ── 第十六轮：改的那一行的「不报」从反面证——例外的那一半（图标）──
    ("J118", [(TEST, T9_ICON_DIM, T9_ICON_DIM_OFF)] + source_of("S368"), None, None, K_DIMRULE),  # 图标那个位置的类不记：弄瞎它（又记了进去），只淡图标的规则又被当成让里面的字变淡
    # ── 第十七轮（v8j 修第八轮必改 1）：自闭合本文件组件里「只画图标不误拦」的几处从反面证 ──
    ("J119", [(TEST, T9_CHILD_DEF, T9_CHILD_DEF_ANY)] + source_of("S380"), None, None, K_KEEP),  # 本文件组件不看定义里有没有字、只要有定义就拦：纯 SVG 图标组件被误拦
    ("J120", [(TEST, T9_IDENT_RET, T9_IDENT_RET_ALL)] + source_of("S381"), None, None, K_KEEP),  # 顶层别名不区分 fromReturn、查不到的标识符一律当有字：导入图标别名被误拦
    ("J121", [(TEST, T9_NULL_LIT, T9_NULL_LIT_ON)] + source_of("S383"), None, None, K_KEEP),  # null 返回值不放过：返回 null 的组件被误拦
    ("J122", [(TEST, T9_SVG_ELEM, T9_SVG_ELEM_ALL)] + source_of("S382"), None, None, K_KEEP),  # svg/g 不放过：空片包着 SVG 图标的本文件组件被误拦
    # ── 第十八轮（v8k 修第九轮必改 1）：三处「不误拦」从反面证 ──
    ("J123", [(TEST, T9_CALL_THIS, T9_CALL_THIS_OFF)] + source_of("RI27"), None, None, K_KEEP),  # 类组件 this.t() 不按类成员解析、直接掉进 fromReturn：只画 svg 的 A16b 被误拦
    ("J124", [(TEST, T9_CALL_LOCAL, T9_CALL_LOCAL_FALL)] + source_of("S396"), None, None, K_KEEP),  # 本文件函数返回纯 SVG 不提前回 false、掉进 fromReturn：makeSvg() 被误拦
    ("J125", [(TEST, T9_CALL_RET, T9_CALL_RET_RAW)] + source_of("S397"), None, None, K_KEEP),  # useMemo 参数已核完不看 inspected、直接回 fromReturn：useMemo 返回纯 SVG 被误拦
]


ALL = MUTANTS + DOUBLE + REVERSE


def build_mirror():
    if ROOT.exists():
        for p in ROOT.rglob("node_modules"):
            if p.is_symlink():
                p.unlink()
        shutil.rmtree(ROOT)
    ROOT.mkdir(parents=True)
    PRISTINE.mkdir()
    shutil.copytree(WORKSPACE_APP / "src", PRISTINE / "src")
    for name in ("package.json", "tsconfig.json"):
        shutil.copy2(WORKSPACE_APP / name, PRISTINE / name)
    return sum(1 for _ in (PRISTINE / "src").rglob("*") if _.is_file())


def fresh_work():
    if WORK.exists():
        if (WORK / "node_modules").is_symlink():
            (WORK / "node_modules").unlink()
        shutil.rmtree(WORK)
    shutil.copytree(PRISTINE, WORK)
    os.symlink(WORKSPACE_APP / "node_modules", WORK / "node_modules")


def block_end(line):
    return line.rstrip() == "  ..."


def parse(out):
    """node:test 的 TAP：每条用例 → (ok / not ok, 名字，错误类型，那一段原文)"""
    rows = []
    lines = out.split("\n")
    i = 0
    while i < len(lines):
        m = re.match(r"^(ok|not ok) (\d+) - (.*)$", lines[i])
        if not m:
            i += 1
            continue
        block = []
        j = i + 1
        while j < len(lines) and not block_end(lines[j]) and not lines[j].startswith("#"):
            block.append(lines[j])
            j += 1
        text = "\n".join(block)
        km = re.search(r"^\s+name: '(.*)'$", text, re.M)
        rows.append((m.group(1), m.group(3), km.group(1) if km else "Error", text))
        i = j
    return rows


def run():
    """跑一遍用例。超时（用例卡死）时把这一支整个进程组结束掉再上抛：只结束直接起的那个，底下真正在跑的那一层还留着空转"""
    proc = subprocess.Popen(
        ["node_modules/.bin/tsx", "--test", "--test-reporter=tap", TEST],
        cwd=WORK, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True,
    )
    try:
        out, err = proc.communicate(timeout=180)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, os.SIGKILL)
        except ProcessLookupError:
            pass
        proc.communicate()
        raise
    return parse(out + err), proc.returncode


def apply(changes):
    """按清单改镜像里的文件，返回改动说明"""
    notes = []
    for rel, old, new in changes:
        path = WORK / rel
        if old is None:
            assert not path.exists(), f"{rel} 已存在"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(new, encoding="utf-8")
            notes.append(f"新建 {rel}")
            continue
        if old == MOVE:
            source = WORK / new
            assert source.is_file() and not path.exists(), f"挪不动 {new} → {rel}"
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(source), str(path))
            notes.append(f"{new} 挪到 {rel}")
            continue
        src = path.read_text(encoding="utf-8")
        if old == APPEND:
            path.write_text(src + new, encoding="utf-8")
            notes.append(f"{rel} 末尾追加 {new.strip()[:70]!r}")
            continue
        assert src.count(old) == 1, f"原文在 {rel} 里出现 {src.count(old)} 次，应恰好一次：{old[:60]!r}"
        path.write_text(src.replace(old, new), encoding="utf-8")
        notes.append(f"{rel}：{old.strip()[:70]!r} → {new.strip()[:70]!r}")
    return "；".join(notes)


def judge(mid, change, expect, rows, code, loose=False):
    """按指望给这一个变异体的结果归类，返回 (类别, 要打印的几行)"""
    failed = [r for r in rows if r[0] != "ok"]
    ran = len(rows)
    tail = [f"      ✖ {r[1]}（{r[2]}）" for r in failed]
    if expect is 等价:
        if failed or code != 0 or ran != n_tests:
            return "eq_fail", [f"{mid}  等价·误报（挂了 {len(failed)} 条，应跑完 {n_tests} 条、实际 {ran} 条）  {change}"] + tail
        return "eq_pass", [f"{mid}  等价·通过  {change}"]
    if loose:
        # 只分「挂没挂」：挂了就算杀死
        if not failed:
            return "survived", [f"{mid}  存活（全过）  {change}"]
        return "killed", [f"{mid}  杀死（没对原因）  {change}"] + tail
    misses = []
    for name, kind, snippet in expect:
        hit = next((r for r in failed if name in r[1]), None)
        if hit is None:
            misses.append(f"「{name}」没挂")
        elif kind and hit[2] != kind:
            misses.append(f"「{name}」挂的是 {hit[2]}，应是 {kind}")
        elif snippet and snippet not in hit[3]:
            misses.append(f"「{name}」原因里没有 {snippet!r}")
    if not failed:
        return "survived", [f"{mid}  存活（全过）  {change}"]
    if misses:
        return "wrong", [f"{mid}  挂了但原因不对：{'；'.join(misses)}  {change}"] + tail
    return "killed", [f"{mid}  杀死  {change}"] + tail


n_tests = N_TESTS


def main(prefixes, test_at=None, test_file=None):
    global n_tests
    n = build_mirror()
    loose = False
    if test_at:
        # 用例换成那个提交里的那一份；只分「挂没挂」、不跑 D 组
        shown = subprocess.run(
            ["git", "-C", str(REPO), "show", f"{test_at}:water-erp/apps/supplier-portal-next/{TEST}"],
            capture_output=True, text=True, check=True,
        ).stdout
        (PRISTINE / TEST).write_text(shown, encoding="utf-8")
        loose = True
    if test_file:
        # 用例换成指定的那一份文件（还没提交的草稿）；同样只分「挂没挂」
        (PRISTINE / TEST).write_text(pathlib.Path(test_file).read_text(encoding="utf-8"), encoding="utf-8")
        loose = True
    print(f"镜像：从工作区拷了 {n} 个源码文件；每跑一个变异体重拷一份" + (f"；用例取自提交 {test_at}" if test_at else f"；用例取自文件 {test_file}" if test_file else ""))
    fresh_work()
    rows, code = run()
    bad = [r for r in rows if r[0] != "ok"]
    assert not bad and code == 0, f"原样对照应全过，实际：{[(r[0], r[1]) for r in rows]}"
    if loose:
        n_tests = len(rows)
    assert len(rows) == n_tests, f"原样对照应跑完 {n_tests} 条，实际 {len(rows)} 条"
    print(f"原样对照：{n_tests} 条全过")
    skipped = 0
    if not loose:
        # 用例里要弄瞎的每一行原文，都得在用例里恰好出现一次——写错一个字，那个变异体就成了原样（会被记成「等价·通过」）
        pristine_test = (PRISTINE / TEST).read_text(encoding="utf-8")
        for mid, spec, old, new, expect in ALL:
            if prefixes and not any(mid.startswith(p) for p in prefixes):
                continue
            for rel, o, n_ in spec if isinstance(spec, list) else [(spec, old, new)]:
                if rel == TEST and o not in (None, APPEND):
                    cnt = pristine_test.count(o)
                    assert cnt == 1, f"{mid}：用例里的原文出现 {cnt} 次，应恰好一次：{o[:70]!r}"
        print("开工前核对：要弄瞎的每一行原文都在用例里恰好出现一次")
    counts = {"killed": 0, "survived": 0, "wrong": 0, "eq_pass": 0, "eq_fail": 0, "cant": 0}
    for mid, spec, old, new, expect in ALL:
        if prefixes and not any(mid.startswith(p) for p in prefixes):
            continue
        changes = spec if isinstance(spec, list) else [(spec, old, new)]
        if loose and (mid.startswith("D") or any(rel == TEST for rel, _, _ in changes)):
            # 换了用例就没有「弄瞎用例」可言；改用例本身的 Z 组、改用例清单的那几个（照提示把文件加进清单）也是对着现在的用例说的
            skipped += 1
            continue
        fresh_work()
        try:
            change = apply(changes)
        except AssertionError as e:
            counts["cant"] += 1
            print(f"{mid}  改不动：{e}", flush=True)
            continue
        try:
            rows, code = run()
        except subprocess.TimeoutExpired:
            counts["cant"] += 1
            print(f"{mid}  超时（180 秒）  {change}", flush=True)
            continue
        kind, lines = judge(mid, change, expect, rows, code, loose)
        counts[kind] += 1
        print("\n".join(lines), flush=True)
    total = sum(counts.values())
    if skipped:
        print(f"换了用例，没跑 D 组、J 组（都要改用例）、改用例本身的 Z 组和改用例清单的那几个，共 {skipped} 个")
    print(
        f"\n变异体 {total}；指望挂的里面杀死 {counts['killed']}、存活 {counts['survived']}、红的原因不对 {counts['wrong']}；"
        f"等价的里面通过 {counts['eq_pass']}、误报 {counts['eq_fail']}；改不动 {counts['cant']}"
    )


if __name__ == "__main__":
    args = sys.argv[1:]

    def take(name):
        """取一个带值的选项"""
        if name in args:
            i = args.index(name)
            value = args[i + 1]
            del args[i:i + 2]
            return value
        return None

    app = take("--app")
    if app:
        WORKSPACE_APP = pathlib.Path(app).resolve()
    root = take("--root")
    if root:
        ROOT = pathlib.Path(root)
    PRISTINE, WORK = ROOT / "pristine", ROOT / "work"
    check_roots()
    main(args, take("--test-at"), take("--test-file"))
