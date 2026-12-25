// Maps each name an `icon` field or argument can hold to its boxel-icons
// icon. Kebab-case keys are boxel-icons names; the PascalCase keys at the end
// of REGISTRY are older names that stored data still uses.
import LegacyAlignJustify from '@cardstack/boxel-icons/align-justify';
import LegacyAperture from '@cardstack/boxel-icons/aperture';
import LegacyArrowDown from '@cardstack/boxel-icons/arrow-down';
import LegacyArrowRight from '@cardstack/boxel-icons/arrow-right';
import LegacyArrowUp from '@cardstack/boxel-icons/arrow-up';
import LegacyArrowUpLeft from '@cardstack/boxel-icons/arrow-up-left';
import LegacyAtom from '@cardstack/boxel-icons/atom';
import LegacyBookCopy from '@cardstack/boxel-icons/book-copy';
import LegacyBox from '@cardstack/boxel-icons/box';
import LegacyCaretDown from '@cardstack/boxel-icons/caret-down';
import LegacyCaretLeft from '@cardstack/boxel-icons/caret-left';
import LegacyCaretRight from '@cardstack/boxel-icons/caret-right';
import LegacyCheck from '@cardstack/boxel-icons/check';
import LegacyChevronDown from '@cardstack/boxel-icons/chevron-down';
import LegacyChevronRight from '@cardstack/boxel-icons/chevron-right';
import LegacyCircle from '@cardstack/boxel-icons/circle';
import LegacyCircleAlert from '@cardstack/boxel-icons/circle-alert';
import LegacyCircleCheck from '@cardstack/boxel-icons/circle-check';
import LegacyCircleDot from '@cardstack/boxel-icons/circle-dot';
import LegacyCircleMinus from '@cardstack/boxel-icons/circle-minus';
import LegacyCirclePlus from '@cardstack/boxel-icons/circle-plus';
import LegacyCode from '@cardstack/boxel-icons/code';
import LegacyCopy from '@cardstack/boxel-icons/copy';
import LegacyCornerDownRight from '@cardstack/boxel-icons/corner-down-right';
import LegacyCreditCard from '@cardstack/boxel-icons/credit-card';
import LegacyCropPortrait from '@cardstack/boxel-icons/crop-portrait';
import LegacyEllipsis from '@cardstack/boxel-icons/ellipsis';
import LegacyEye from '@cardstack/boxel-icons/eye';
import LegacyFile from '@cardstack/boxel-icons/file';
import LegacyFileAlert from '@cardstack/boxel-icons/file-alert';
import LegacyFolder from '@cardstack/boxel-icons/folder';
import LegacyForm from '@cardstack/boxel-icons/form';
import LegacyFunnel from '@cardstack/boxel-icons/funnel';
import LegacyGitFork from '@cardstack/boxel-icons/git-fork';
import LegacyGlobe from '@cardstack/boxel-icons/globe';
import LegacyGrid3x3 from '@cardstack/boxel-icons/grid-3x3';
import LegacyHexagon from '@cardstack/boxel-icons/hexagon';
import LegacyHighlighter from '@cardstack/boxel-icons/highlighter';
import LegacyImage from '@cardstack/boxel-icons/image';
import LegacyLayoutGrid from '@cardstack/boxel-icons/layout-grid';
import LegacyLink from '@cardstack/boxel-icons/link';
import LegacyList from '@cardstack/boxel-icons/list';
import LegacyLoaderCircle from '@cardstack/boxel-icons/loader-circle';
import LegacyLock from '@cardstack/boxel-icons/lock';
import LegacyPencil from '@cardstack/boxel-icons/pencil';
import LegacyPlus from '@cardstack/boxel-icons/plus';
import LegacyRectangleHorizontal from '@cardstack/boxel-icons/rectangle-horizontal';
import LegacyRectangleVertical from '@cardstack/boxel-icons/rectangle-vertical';
import LegacyRows4 from '@cardstack/boxel-icons/rows-4';
import LegacySearch from '@cardstack/boxel-icons/search';
import LegacySend from '@cardstack/boxel-icons/send';
import LegacyShare2 from '@cardstack/boxel-icons/share-2';
import LegacySparkle from '@cardstack/boxel-icons/sparkle';
import LegacyStar from '@cardstack/boxel-icons/star';
import LegacyStarHalf from '@cardstack/boxel-icons/star-half';
import LegacyTextCursorInput from '@cardstack/boxel-icons/text-cursor-input';
import LegacyTriangleAlert from '@cardstack/boxel-icons/triangle-alert';
import LegacyUsers from '@cardstack/boxel-icons/users';
import PretuiIcon001 from '@cardstack/boxel-icons/activity';
import PretuiIcon002 from '@cardstack/boxel-icons/activity-heartbeat';
import PretuiIcon003 from '@cardstack/boxel-icons/adjustments-horizontal';
import PretuiIcon004 from '@cardstack/boxel-icons/alert-triangle';
import PretuiIcon005 from '@cardstack/boxel-icons/app-window';
import PretuiIcon006 from '@cardstack/boxel-icons/arrow-down-a-z';
import PretuiIcon007 from '@cardstack/boxel-icons/arrow-down-up';
import PretuiIcon008 from '@cardstack/boxel-icons/arrow-left-right';
import PretuiIcon009 from '@cardstack/boxel-icons/arrow-right';
import PretuiIcon010 from '@cardstack/boxel-icons/arrow-sharp-turn-right';
import PretuiIcon011 from '@cardstack/boxel-icons/arrows-diagonal';
import PretuiIcon012 from '@cardstack/boxel-icons/arrows-diff';
import PretuiIcon013 from '@cardstack/boxel-icons/arrows-down-up';
import PretuiIcon014 from '@cardstack/boxel-icons/arrows-exchange';
import PretuiIcon015 from '@cardstack/boxel-icons/arrows-maximize';
import PretuiIcon016 from '@cardstack/boxel-icons/aspect-ratio';
import PretuiIcon017 from '@cardstack/boxel-icons/at-sign';
import PretuiIcon018 from '@cardstack/boxel-icons/audio-lines';
import PretuiIcon019 from '@cardstack/boxel-icons/audio-waveform';
import PretuiIcon020 from '@cardstack/boxel-icons/badge';
import PretuiIcon021 from '@cardstack/boxel-icons/badge-check';
import PretuiIcon022 from '@cardstack/boxel-icons/badge-info';
import PretuiIcon023 from '@cardstack/boxel-icons/banknote';
import PretuiIcon024 from '@cardstack/boxel-icons/bell';
import PretuiIcon025 from '@cardstack/boxel-icons/bell-plus';
import PretuiIcon026 from '@cardstack/boxel-icons/bell-ring';
import PretuiIcon027 from '@cardstack/boxel-icons/binary';
import PretuiIcon028 from '@cardstack/boxel-icons/binary-tree-2';
import PretuiIcon029 from '@cardstack/boxel-icons/blend';
import PretuiIcon030 from '@cardstack/boxel-icons/blocks';
import PretuiIcon031 from '@cardstack/boxel-icons/book-open';
import PretuiIcon032 from '@cardstack/boxel-icons/bot-message-square';
import PretuiIcon033 from '@cardstack/boxel-icons/box-model';
import PretuiIcon034 from '@cardstack/boxel-icons/box-off';
import PretuiIcon035 from '@cardstack/boxel-icons/braces';
import PretuiIcon036 from '@cardstack/boxel-icons/brackets';
import PretuiIcon037 from '@cardstack/boxel-icons/brackets-contain';
import PretuiIcon038 from '@cardstack/boxel-icons/brackets-contain-end';
import PretuiIcon039 from '@cardstack/boxel-icons/brackets-contain-start';
import PretuiIcon040 from '@cardstack/boxel-icons/brain';
import PretuiIcon041 from '@cardstack/boxel-icons/brain-circuit';
import PretuiIcon042 from '@cardstack/boxel-icons/briefcase-business';
import PretuiIcon043 from '@cardstack/boxel-icons/calendar';
import PretuiIcon044 from '@cardstack/boxel-icons/calendar-check';
import PretuiIcon045 from '@cardstack/boxel-icons/calendar-clock';
import PretuiIcon046 from '@cardstack/boxel-icons/calendar-code';
import PretuiIcon047 from '@cardstack/boxel-icons/calendar-days';
import PretuiIcon048 from '@cardstack/boxel-icons/calendar-fold';
import PretuiIcon049 from '@cardstack/boxel-icons/calendar-range';
import PretuiIcon050 from '@cardstack/boxel-icons/capsule';
import PretuiIcon051 from '@cardstack/boxel-icons/carousel-horizontal';
import PretuiIcon052 from '@cardstack/boxel-icons/chart-bar';
import PretuiIcon053 from '@cardstack/boxel-icons/chart-line';
import PretuiIcon054 from '@cardstack/boxel-icons/chart-network';
import PretuiIcon055 from '@cardstack/boxel-icons/chart-no-axes-column';
import PretuiIcon056 from '@cardstack/boxel-icons/chart-no-axes-column-increasing';
import PretuiIcon057 from '@cardstack/boxel-icons/chart-no-axes-gantt';
import PretuiIcon058 from '@cardstack/boxel-icons/chart-spline';
import PretuiIcon059 from '@cardstack/boxel-icons/check';
import PretuiIcon060 from '@cardstack/boxel-icons/checkbox';
import PretuiIcon061 from '@cardstack/boxel-icons/chevron-down';
import PretuiIcon062 from '@cardstack/boxel-icons/chevrons-down';
import PretuiIcon063 from '@cardstack/boxel-icons/chevrons-left-right';
import PretuiIcon064 from '@cardstack/boxel-icons/chevrons-right';
import PretuiIcon065 from '@cardstack/boxel-icons/chevrons-up-down';
import PretuiIcon066 from '@cardstack/boxel-icons/circle-alert';
import PretuiIcon067 from '@cardstack/boxel-icons/circle-check';
import PretuiIcon068 from '@cardstack/boxel-icons/circle-check-big';
import PretuiIcon069 from '@cardstack/boxel-icons/circle-dashed';
import PretuiIcon070 from '@cardstack/boxel-icons/circle-dot';
import PretuiIcon071 from '@cardstack/boxel-icons/circle-dot-dashed';
import PretuiIcon072 from '@cardstack/boxel-icons/circle-gauge';
import PretuiIcon073 from '@cardstack/boxel-icons/circle-minus';
import PretuiIcon074 from '@cardstack/boxel-icons/circle-plus';
import PretuiIcon075 from '@cardstack/boxel-icons/circle-plus-2';
import PretuiIcon076 from '@cardstack/boxel-icons/circle-square';
import PretuiIcon077 from '@cardstack/boxel-icons/circle-user-round';
import PretuiIcon078 from '@cardstack/boxel-icons/clipboard-check';
import PretuiIcon079 from '@cardstack/boxel-icons/clipboard-list';
import PretuiIcon080 from '@cardstack/boxel-icons/clipboard-text';
import PretuiIcon081 from '@cardstack/boxel-icons/clock';
import PretuiIcon082 from '@cardstack/boxel-icons/clock-3';
import PretuiIcon083 from '@cardstack/boxel-icons/clock-pause';
import PretuiIcon084 from '@cardstack/boxel-icons/cloud-upload';
import PretuiIcon085 from '@cardstack/boxel-icons/code';
import PretuiIcon086 from '@cardstack/boxel-icons/color-swatch';
import PretuiIcon087 from '@cardstack/boxel-icons/columns-2';
import PretuiIcon088 from '@cardstack/boxel-icons/columns-3';
import PretuiIcon089 from '@cardstack/boxel-icons/columns-4';
import PretuiIcon090 from '@cardstack/boxel-icons/command';
import PretuiIcon091 from '@cardstack/boxel-icons/contact';
import PretuiIcon092 from '@cardstack/boxel-icons/copy';
import PretuiIcon093 from '@cardstack/boxel-icons/crop';
import PretuiIcon094 from '@cardstack/boxel-icons/cube';
import PretuiIcon095 from '@cardstack/boxel-icons/dashboard';
import PretuiIcon096 from '@cardstack/boxel-icons/diff';
import PretuiIcon097 from '@cardstack/boxel-icons/dock';
import PretuiIcon098 from '@cardstack/boxel-icons/dots-vertical';
import PretuiIcon099 from '@cardstack/boxel-icons/earth';
import PretuiIcon100 from '@cardstack/boxel-icons/ellipsis';
import PretuiIcon101 from '@cardstack/boxel-icons/external-link';
import PretuiIcon102 from '@cardstack/boxel-icons/eye';
import PretuiIcon103 from '@cardstack/boxel-icons/eye-dotted';
import PretuiIcon104 from '@cardstack/boxel-icons/eye-off';
import PretuiIcon105 from '@cardstack/boxel-icons/file-chart-column';
import PretuiIcon106 from '@cardstack/boxel-icons/file-check-2';
import PretuiIcon107 from '@cardstack/boxel-icons/file-code';
import PretuiIcon108 from '@cardstack/boxel-icons/file-input';
import PretuiIcon109 from '@cardstack/boxel-icons/file-json';
import PretuiIcon110 from '@cardstack/boxel-icons/file-off';
import PretuiIcon111 from '@cardstack/boxel-icons/file-text';
import PretuiIcon112 from '@cardstack/boxel-icons/file-type';
import PretuiIcon113 from '@cardstack/boxel-icons/file-up';
import PretuiIcon114 from '@cardstack/boxel-icons/file-warning';
import PretuiIcon115 from '@cardstack/boxel-icons/film';
import PretuiIcon116 from '@cardstack/boxel-icons/filter';
import PretuiIcon117 from '@cardstack/boxel-icons/filter-check';
import PretuiIcon118 from '@cardstack/boxel-icons/focus';
import PretuiIcon119 from '@cardstack/boxel-icons/fold-vertical';
import PretuiIcon120 from '@cardstack/boxel-icons/forms';
import PretuiIcon121 from '@cardstack/boxel-icons/frame';
import PretuiIcon122 from '@cardstack/boxel-icons/gallery-horizontal';
import PretuiIcon123 from '@cardstack/boxel-icons/gauge';
import PretuiIcon124 from '@cardstack/boxel-icons/git-branch';
import PretuiIcon125 from '@cardstack/boxel-icons/git-compare';
import PretuiIcon126 from '@cardstack/boxel-icons/gradienter';
import PretuiIcon127 from '@cardstack/boxel-icons/grid-2x2';
import PretuiIcon128 from '@cardstack/boxel-icons/grid-2x2-check';
import PretuiIcon129 from '@cardstack/boxel-icons/grid-3x3';
import PretuiIcon130 from '@cardstack/boxel-icons/grid-pattern';
import PretuiIcon131 from '@cardstack/boxel-icons/grip';
import PretuiIcon132 from '@cardstack/boxel-icons/group';
import PretuiIcon133 from '@cardstack/boxel-icons/hash';
import PretuiIcon134 from '@cardstack/boxel-icons/help-circle';
import PretuiIcon135 from '@cardstack/boxel-icons/hierarchy';
import PretuiIcon136 from '@cardstack/boxel-icons/hierarchy-3';
import PretuiIcon137 from '@cardstack/boxel-icons/hourglass';
import PretuiIcon138 from '@cardstack/boxel-icons/icons';
import PretuiIcon139 from '@cardstack/boxel-icons/id-badge';
import PretuiIcon140 from '@cardstack/boxel-icons/image';
import PretuiIcon141 from '@cardstack/boxel-icons/image-play';
import PretuiIcon142 from '@cardstack/boxel-icons/image-up';
import PretuiIcon143 from '@cardstack/boxel-icons/images';
import PretuiIcon144 from '@cardstack/boxel-icons/infinity';
import PretuiIcon145 from '@cardstack/boxel-icons/info';
import PretuiIcon146 from '@cardstack/boxel-icons/joystick';
import PretuiIcon147 from '@cardstack/boxel-icons/kanban';
import PretuiIcon148 from '@cardstack/boxel-icons/key-round';
import PretuiIcon149 from '@cardstack/boxel-icons/keyboard';
import PretuiIcon150 from '@cardstack/boxel-icons/label';
import PretuiIcon151 from '@cardstack/boxel-icons/layers';
import PretuiIcon152 from '@cardstack/boxel-icons/layers-2';
import PretuiIcon153 from '@cardstack/boxel-icons/layout-board-split';
import PretuiIcon154 from '@cardstack/boxel-icons/layout-bottombar';
import PretuiIcon155 from '@cardstack/boxel-icons/layout-cards';
import PretuiIcon156 from '@cardstack/boxel-icons/layout-collage';
import PretuiIcon157 from '@cardstack/boxel-icons/layout-columns';
import PretuiIcon158 from '@cardstack/boxel-icons/layout-dashboard';
import PretuiIcon159 from '@cardstack/boxel-icons/layout-grid';
import PretuiIcon160 from '@cardstack/boxel-icons/layout-list';
import PretuiIcon161 from '@cardstack/boxel-icons/layout-rows';
import PretuiIcon162 from '@cardstack/boxel-icons/layout-sidebar';
import PretuiIcon163 from '@cardstack/boxel-icons/layout-sidebar-right';
import PretuiIcon164 from '@cardstack/boxel-icons/layout-template';
import PretuiIcon165 from '@cardstack/boxel-icons/library-big';
import PretuiIcon166 from '@cardstack/boxel-icons/lightbulb';
import PretuiIcon167 from '@cardstack/boxel-icons/link';
import PretuiIcon168 from '@cardstack/boxel-icons/link-2-off';
import PretuiIcon169 from '@cardstack/boxel-icons/list';
import PretuiIcon170 from '@cardstack/boxel-icons/list-check';
import PretuiIcon171 from '@cardstack/boxel-icons/list-checks';
import PretuiIcon172 from '@cardstack/boxel-icons/list-collapse';
import PretuiIcon173 from '@cardstack/boxel-icons/list-details';
import PretuiIcon174 from '@cardstack/boxel-icons/list-filter';
import PretuiIcon175 from '@cardstack/boxel-icons/list-minus';
import PretuiIcon176 from '@cardstack/boxel-icons/list-numbers';
import PretuiIcon177 from '@cardstack/boxel-icons/list-ordered';
import PretuiIcon178 from '@cardstack/boxel-icons/list-search';
import PretuiIcon179 from '@cardstack/boxel-icons/list-tree';
import PretuiIcon180 from '@cardstack/boxel-icons/list-video';
import PretuiIcon181 from '@cardstack/boxel-icons/loader';
import PretuiIcon182 from '@cardstack/boxel-icons/loader-2';
import PretuiIcon183 from '@cardstack/boxel-icons/loader-circle';
import PretuiIcon184 from '@cardstack/boxel-icons/lock-keyhole';
import PretuiIcon185 from '@cardstack/boxel-icons/magnet';
import PretuiIcon186 from '@cardstack/boxel-icons/mail';
import PretuiIcon187 from '@cardstack/boxel-icons/marquee';
import PretuiIcon188 from '@cardstack/boxel-icons/menu-2';
import PretuiIcon189 from '@cardstack/boxel-icons/menu-deep';
import PretuiIcon190 from '@cardstack/boxel-icons/message';
import PretuiIcon191 from '@cardstack/boxel-icons/message-circle';
import PretuiIcon192 from '@cardstack/boxel-icons/message-circle-up';
import PretuiIcon193 from '@cardstack/boxel-icons/message-question';
import PretuiIcon194 from '@cardstack/boxel-icons/message-square';
import PretuiIcon195 from '@cardstack/boxel-icons/message-square-more';
import PretuiIcon196 from '@cardstack/boxel-icons/messages';
import PretuiIcon197 from '@cardstack/boxel-icons/messages-square';
import PretuiIcon198 from '@cardstack/boxel-icons/meter-square';
import PretuiIcon199 from '@cardstack/boxel-icons/monitor-play';
import PretuiIcon200 from '@cardstack/boxel-icons/mouse-pointer';
import PretuiIcon201 from '@cardstack/boxel-icons/mouse-pointer-click';
import PretuiIcon202 from '@cardstack/boxel-icons/navigation';
import PretuiIcon203 from '@cardstack/boxel-icons/network';
import PretuiIcon204 from '@cardstack/boxel-icons/number-123';
import PretuiIcon205 from '@cardstack/boxel-icons/paint-roller';
import PretuiIcon206 from '@cardstack/boxel-icons/paintbrush';
import PretuiIcon207 from '@cardstack/boxel-icons/paintbrush-vertical';
import PretuiIcon208 from '@cardstack/boxel-icons/palette';
import PretuiIcon209 from '@cardstack/boxel-icons/panel-bottom';
import PretuiIcon210 from '@cardstack/boxel-icons/panel-right';
import PretuiIcon211 from '@cardstack/boxel-icons/panel-top';
import PretuiIcon212 from '@cardstack/boxel-icons/panel-top-close';
import PretuiIcon213 from '@cardstack/boxel-icons/panel-top-dashed';
import PretuiIcon214 from '@cardstack/boxel-icons/panel-top-open';
import PretuiIcon215 from '@cardstack/boxel-icons/panels-top-left';
import PretuiIcon216 from '@cardstack/boxel-icons/password';
import PretuiIcon217 from '@cardstack/boxel-icons/pen-line';
import PretuiIcon218 from '@cardstack/boxel-icons/pencil';
import PretuiIcon219 from '@cardstack/boxel-icons/pencil-check';
import PretuiIcon220 from '@cardstack/boxel-icons/phone';
import PretuiIcon221 from '@cardstack/boxel-icons/picture-in-picture-on';
import PretuiIcon222 from '@cardstack/boxel-icons/pin';
import PretuiIcon223 from '@cardstack/boxel-icons/pipette';
import PretuiIcon224 from '@cardstack/boxel-icons/play';
import PretuiIcon225 from '@cardstack/boxel-icons/plus';
import PretuiIcon226 from '@cardstack/boxel-icons/plus-minus';
import PretuiIcon227 from '@cardstack/boxel-icons/pointer';
import PretuiIcon228 from '@cardstack/boxel-icons/qr-code';
import PretuiIcon229 from '@cardstack/boxel-icons/quote';
import PretuiIcon230 from '@cardstack/boxel-icons/radio';
import PretuiIcon231 from '@cardstack/boxel-icons/radio-tower';
import PretuiIcon232 from '@cardstack/boxel-icons/rectangle-horizontal';
import PretuiIcon233 from '@cardstack/boxel-icons/refresh-cw';
import PretuiIcon234 from '@cardstack/boxel-icons/resize';
import PretuiIcon235 from '@cardstack/boxel-icons/rewind-forward-15';
import PretuiIcon236 from '@cardstack/boxel-icons/rocket';
import PretuiIcon237 from '@cardstack/boxel-icons/route';
import PretuiIcon238 from '@cardstack/boxel-icons/route-square';
import PretuiIcon239 from '@cardstack/boxel-icons/rows-2';
import PretuiIcon240 from '@cardstack/boxel-icons/rows-3';
import PretuiIcon241 from '@cardstack/boxel-icons/rows-4';
import PretuiIcon242 from '@cardstack/boxel-icons/rss';
import PretuiIcon243 from '@cardstack/boxel-icons/ruler';
import PretuiIcon244 from '@cardstack/boxel-icons/scale';
import PretuiIcon245 from '@cardstack/boxel-icons/scan';
import PretuiIcon246 from '@cardstack/boxel-icons/scan-eye';
import PretuiIcon247 from '@cardstack/boxel-icons/scan-line';
import PretuiIcon248 from '@cardstack/boxel-icons/scissors';
import PretuiIcon249 from '@cardstack/boxel-icons/scroll';
import PretuiIcon250 from '@cardstack/boxel-icons/search';
import PretuiIcon251 from '@cardstack/boxel-icons/search-check';
import PretuiIcon252 from '@cardstack/boxel-icons/search-code';
import PretuiIcon253 from '@cardstack/boxel-icons/section';
import PretuiIcon254 from '@cardstack/boxel-icons/select';
import PretuiIcon255 from '@cardstack/boxel-icons/selector';
import PretuiIcon256 from '@cardstack/boxel-icons/separator-horizontal';
import PretuiIcon257 from '@cardstack/boxel-icons/separator-vertical';
import PretuiIcon258 from '@cardstack/boxel-icons/shield-check';
import PretuiIcon259 from '@cardstack/boxel-icons/shuffle';
import PretuiIcon260 from '@cardstack/boxel-icons/signature';
import PretuiIcon261 from '@cardstack/boxel-icons/sitemap';
import PretuiIcon262 from '@cardstack/boxel-icons/skip-forward';
import PretuiIcon263 from '@cardstack/boxel-icons/sliders-horizontal';
import PretuiIcon264 from '@cardstack/boxel-icons/sliders-vertical';
import PretuiIcon265 from '@cardstack/boxel-icons/smile-plus';
import PretuiIcon266 from '@cardstack/boxel-icons/sparkles';
import PretuiIcon267 from '@cardstack/boxel-icons/speakerphone';
import PretuiIcon268 from '@cardstack/boxel-icons/spline';
import PretuiIcon269 from '@cardstack/boxel-icons/square-check-big';
import PretuiIcon270 from '@cardstack/boxel-icons/square-function';
import PretuiIcon271 from '@cardstack/boxel-icons/square-menu';
import PretuiIcon272 from '@cardstack/boxel-icons/square-pen';
import PretuiIcon273 from '@cardstack/boxel-icons/square-terminal';
import PretuiIcon274 from '@cardstack/boxel-icons/stack';
import PretuiIcon275 from '@cardstack/boxel-icons/stack-forward';
import PretuiIcon276 from '@cardstack/boxel-icons/stamp';
import PretuiIcon277 from '@cardstack/boxel-icons/star';
import PretuiIcon278 from '@cardstack/boxel-icons/table';
import PretuiIcon279 from '@cardstack/boxel-icons/table-2';
import PretuiIcon280 from '@cardstack/boxel-icons/table-alias';
import PretuiIcon281 from '@cardstack/boxel-icons/table-of-contents';
import PretuiIcon282 from '@cardstack/boxel-icons/table-options';
import PretuiIcon283 from '@cardstack/boxel-icons/table-properties';
import PretuiIcon284 from '@cardstack/boxel-icons/table-row';
import PretuiIcon285 from '@cardstack/boxel-icons/tag';
import PretuiIcon286 from '@cardstack/boxel-icons/tags';
import PretuiIcon287 from '@cardstack/boxel-icons/terminal';
import PretuiIcon288 from '@cardstack/boxel-icons/text';
import PretuiIcon289 from '@cardstack/boxel-icons/text-cursor-input';
import PretuiIcon290 from '@cardstack/boxel-icons/text-quote';
import PretuiIcon291 from '@cardstack/boxel-icons/thumbs-up';
import PretuiIcon292 from '@cardstack/boxel-icons/timeline';
import PretuiIcon293 from '@cardstack/boxel-icons/toggle-left';
import PretuiIcon294 from '@cardstack/boxel-icons/toggle-right';
import PretuiIcon295 from '@cardstack/boxel-icons/tools';
import PretuiIcon296 from '@cardstack/boxel-icons/tooltip';
import PretuiIcon297 from '@cardstack/boxel-icons/triangle-alert';
import PretuiIcon298 from '@cardstack/boxel-icons/type';
import PretuiIcon299 from '@cardstack/boxel-icons/user';
import PretuiIcon300 from '@cardstack/boxel-icons/users';
import PretuiIcon301 from '@cardstack/boxel-icons/variable';
import PretuiIcon302 from '@cardstack/boxel-icons/video';
import PretuiIcon303 from '@cardstack/boxel-icons/wallpaper';
import PretuiIcon304 from '@cardstack/boxel-icons/wand';
import PretuiIcon305 from '@cardstack/boxel-icons/wand-sparkles';
import PretuiIcon306 from '@cardstack/boxel-icons/window';
import PretuiIcon307 from '@cardstack/boxel-icons/workflow';
import PretuiIcon308 from '@cardstack/boxel-icons/zoom-in';
import PretuiIcon309 from '@cardstack/boxel-icons/zoom-pan';
import PretuiIcon310 from '@cardstack/boxel-icons/archive';
import PretuiIcon311 from '@cardstack/boxel-icons/file-settings';
import PretuiIcon312 from '@cardstack/boxel-icons/star-off';
import PretuiIcon313 from '@cardstack/boxel-icons/trash-2';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- icons are invoked dynamically
const REGISTRY: Record<string, any> = {
  activity: PretuiIcon001,
  'activity-heartbeat': PretuiIcon002,
  'adjustments-horizontal': PretuiIcon003,
  'alert-triangle': PretuiIcon004,
  'app-window': PretuiIcon005,
  archive: PretuiIcon310,
  'arrow-down-a-z': PretuiIcon006,
  'arrow-down-up': PretuiIcon007,
  'arrow-left-right': PretuiIcon008,
  'arrow-right': PretuiIcon009,
  'arrow-sharp-turn-right': PretuiIcon010,
  'arrows-diagonal': PretuiIcon011,
  'arrows-diff': PretuiIcon012,
  'arrows-down-up': PretuiIcon013,
  'arrows-exchange': PretuiIcon014,
  'arrows-maximize': PretuiIcon015,
  'aspect-ratio': PretuiIcon016,
  'at-sign': PretuiIcon017,
  'audio-lines': PretuiIcon018,
  'audio-waveform': PretuiIcon019,
  badge: PretuiIcon020,
  'badge-check': PretuiIcon021,
  'badge-info': PretuiIcon022,
  banknote: PretuiIcon023,
  bell: PretuiIcon024,
  'bell-plus': PretuiIcon025,
  'bell-ring': PretuiIcon026,
  binary: PretuiIcon027,
  'binary-tree-2': PretuiIcon028,
  blend: PretuiIcon029,
  blocks: PretuiIcon030,
  'book-open': PretuiIcon031,
  'bot-message-square': PretuiIcon032,
  'box-model': PretuiIcon033,
  'box-off': PretuiIcon034,
  braces: PretuiIcon035,
  brackets: PretuiIcon036,
  'brackets-contain': PretuiIcon037,
  'brackets-contain-end': PretuiIcon038,
  'brackets-contain-start': PretuiIcon039,
  brain: PretuiIcon040,
  'brain-circuit': PretuiIcon041,
  'briefcase-business': PretuiIcon042,
  calendar: PretuiIcon043,
  'calendar-check': PretuiIcon044,
  'calendar-clock': PretuiIcon045,
  'calendar-code': PretuiIcon046,
  'calendar-days': PretuiIcon047,
  'calendar-fold': PretuiIcon048,
  'calendar-range': PretuiIcon049,
  capsule: PretuiIcon050,
  'carousel-horizontal': PretuiIcon051,
  'chart-bar': PretuiIcon052,
  'chart-line': PretuiIcon053,
  'chart-network': PretuiIcon054,
  'chart-no-axes-column': PretuiIcon055,
  'chart-no-axes-column-increasing': PretuiIcon056,
  'chart-no-axes-gantt': PretuiIcon057,
  'chart-spline': PretuiIcon058,
  check: PretuiIcon059,
  checkbox: PretuiIcon060,
  'chevron-down': PretuiIcon061,
  'chevrons-down': PretuiIcon062,
  'chevrons-left-right': PretuiIcon063,
  'chevrons-right': PretuiIcon064,
  'chevrons-up-down': PretuiIcon065,
  'circle-alert': PretuiIcon066,
  'circle-check': PretuiIcon067,
  'circle-check-big': PretuiIcon068,
  'circle-dashed': PretuiIcon069,
  'circle-dot': PretuiIcon070,
  'circle-dot-dashed': PretuiIcon071,
  'circle-gauge': PretuiIcon072,
  'circle-minus': PretuiIcon073,
  'circle-plus': PretuiIcon074,
  'circle-plus-2': PretuiIcon075,
  'circle-square': PretuiIcon076,
  'circle-user-round': PretuiIcon077,
  'clipboard-check': PretuiIcon078,
  'clipboard-list': PretuiIcon079,
  'clipboard-text': PretuiIcon080,
  clock: PretuiIcon081,
  'clock-3': PretuiIcon082,
  'clock-pause': PretuiIcon083,
  'cloud-upload': PretuiIcon084,
  code: PretuiIcon085,
  'color-swatch': PretuiIcon086,
  'columns-2': PretuiIcon087,
  'columns-3': PretuiIcon088,
  'columns-4': PretuiIcon089,
  command: PretuiIcon090,
  contact: PretuiIcon091,
  copy: PretuiIcon092,
  crop: PretuiIcon093,
  cube: PretuiIcon094,
  dashboard: PretuiIcon095,
  diff: PretuiIcon096,
  dock: PretuiIcon097,
  'dots-vertical': PretuiIcon098,
  earth: PretuiIcon099,
  ellipsis: PretuiIcon100,
  'external-link': PretuiIcon101,
  eye: PretuiIcon102,
  'eye-dotted': PretuiIcon103,
  'eye-off': PretuiIcon104,
  'file-chart-column': PretuiIcon105,
  'file-check-2': PretuiIcon106,
  'file-code': PretuiIcon107,
  'file-input': PretuiIcon108,
  'file-json': PretuiIcon109,
  'file-off': PretuiIcon110,
  'file-settings': PretuiIcon311,
  'file-text': PretuiIcon111,
  'file-type': PretuiIcon112,
  'file-up': PretuiIcon113,
  'file-warning': PretuiIcon114,
  film: PretuiIcon115,
  filter: PretuiIcon116,
  'filter-check': PretuiIcon117,
  focus: PretuiIcon118,
  'fold-vertical': PretuiIcon119,
  forms: PretuiIcon120,
  frame: PretuiIcon121,
  'gallery-horizontal': PretuiIcon122,
  gauge: PretuiIcon123,
  'git-branch': PretuiIcon124,
  'git-compare': PretuiIcon125,
  gradienter: PretuiIcon126,
  'grid-2x2': PretuiIcon127,
  'grid-2x2-check': PretuiIcon128,
  'grid-3x3': PretuiIcon129,
  'grid-pattern': PretuiIcon130,
  grip: PretuiIcon131,
  group: PretuiIcon132,
  hash: PretuiIcon133,
  'help-circle': PretuiIcon134,
  hierarchy: PretuiIcon135,
  'hierarchy-3': PretuiIcon136,
  hourglass: PretuiIcon137,
  icons: PretuiIcon138,
  'id-badge': PretuiIcon139,
  image: PretuiIcon140,
  'image-play': PretuiIcon141,
  'image-up': PretuiIcon142,
  images: PretuiIcon143,
  infinity: PretuiIcon144,
  info: PretuiIcon145,
  joystick: PretuiIcon146,
  kanban: PretuiIcon147,
  'key-round': PretuiIcon148,
  keyboard: PretuiIcon149,
  label: PretuiIcon150,
  layers: PretuiIcon151,
  'layers-2': PretuiIcon152,
  'layout-board-split': PretuiIcon153,
  'layout-bottombar': PretuiIcon154,
  'layout-cards': PretuiIcon155,
  'layout-collage': PretuiIcon156,
  'layout-columns': PretuiIcon157,
  'layout-dashboard': PretuiIcon158,
  'layout-grid': PretuiIcon159,
  'layout-list': PretuiIcon160,
  'layout-rows': PretuiIcon161,
  'layout-sidebar': PretuiIcon162,
  'layout-sidebar-right': PretuiIcon163,
  'layout-template': PretuiIcon164,
  'library-big': PretuiIcon165,
  lightbulb: PretuiIcon166,
  link: PretuiIcon167,
  'link-2-off': PretuiIcon168,
  list: PretuiIcon169,
  'list-check': PretuiIcon170,
  'list-checks': PretuiIcon171,
  'list-collapse': PretuiIcon172,
  'list-details': PretuiIcon173,
  'list-filter': PretuiIcon174,
  'list-minus': PretuiIcon175,
  'list-numbers': PretuiIcon176,
  'list-ordered': PretuiIcon177,
  'list-search': PretuiIcon178,
  'list-tree': PretuiIcon179,
  'list-video': PretuiIcon180,
  loader: PretuiIcon181,
  'loader-2': PretuiIcon182,
  'loader-circle': PretuiIcon183,
  'lock-keyhole': PretuiIcon184,
  magnet: PretuiIcon185,
  mail: PretuiIcon186,
  marquee: PretuiIcon187,
  'menu-2': PretuiIcon188,
  'menu-deep': PretuiIcon189,
  message: PretuiIcon190,
  'message-circle': PretuiIcon191,
  'message-circle-up': PretuiIcon192,
  'message-question': PretuiIcon193,
  'message-square': PretuiIcon194,
  'message-square-more': PretuiIcon195,
  messages: PretuiIcon196,
  'messages-square': PretuiIcon197,
  'meter-square': PretuiIcon198,
  'monitor-play': PretuiIcon199,
  'mouse-pointer': PretuiIcon200,
  'mouse-pointer-click': PretuiIcon201,
  navigation: PretuiIcon202,
  network: PretuiIcon203,
  'number-123': PretuiIcon204,
  'paint-roller': PretuiIcon205,
  paintbrush: PretuiIcon206,
  'paintbrush-vertical': PretuiIcon207,
  palette: PretuiIcon208,
  'panel-bottom': PretuiIcon209,
  'panel-right': PretuiIcon210,
  'panel-top': PretuiIcon211,
  'panel-top-close': PretuiIcon212,
  'panel-top-dashed': PretuiIcon213,
  'panel-top-open': PretuiIcon214,
  'panels-top-left': PretuiIcon215,
  password: PretuiIcon216,
  'pen-line': PretuiIcon217,
  pencil: PretuiIcon218,
  'pencil-check': PretuiIcon219,
  phone: PretuiIcon220,
  'picture-in-picture-on': PretuiIcon221,
  pin: PretuiIcon222,
  pipette: PretuiIcon223,
  play: PretuiIcon224,
  plus: PretuiIcon225,
  'plus-minus': PretuiIcon226,
  pointer: PretuiIcon227,
  'qr-code': PretuiIcon228,
  quote: PretuiIcon229,
  radio: PretuiIcon230,
  'radio-tower': PretuiIcon231,
  'rectangle-horizontal': PretuiIcon232,
  'refresh-cw': PretuiIcon233,
  resize: PretuiIcon234,
  'rewind-forward-15': PretuiIcon235,
  rocket: PretuiIcon236,
  route: PretuiIcon237,
  'route-square': PretuiIcon238,
  'rows-2': PretuiIcon239,
  'rows-3': PretuiIcon240,
  'rows-4': PretuiIcon241,
  rss: PretuiIcon242,
  ruler: PretuiIcon243,
  scale: PretuiIcon244,
  scan: PretuiIcon245,
  'scan-eye': PretuiIcon246,
  'scan-line': PretuiIcon247,
  scissors: PretuiIcon248,
  scroll: PretuiIcon249,
  search: PretuiIcon250,
  'search-check': PretuiIcon251,
  'search-code': PretuiIcon252,
  section: PretuiIcon253,
  select: PretuiIcon254,
  selector: PretuiIcon255,
  'separator-horizontal': PretuiIcon256,
  'separator-vertical': PretuiIcon257,
  'shield-check': PretuiIcon258,
  shuffle: PretuiIcon259,
  signature: PretuiIcon260,
  sitemap: PretuiIcon261,
  'skip-forward': PretuiIcon262,
  'sliders-horizontal': PretuiIcon263,
  'sliders-vertical': PretuiIcon264,
  'smile-plus': PretuiIcon265,
  sparkles: PretuiIcon266,
  speakerphone: PretuiIcon267,
  spline: PretuiIcon268,
  'square-check-big': PretuiIcon269,
  'square-function': PretuiIcon270,
  'square-menu': PretuiIcon271,
  'square-pen': PretuiIcon272,
  'square-terminal': PretuiIcon273,
  stack: PretuiIcon274,
  'stack-forward': PretuiIcon275,
  stamp: PretuiIcon276,
  star: PretuiIcon277,
  'star-off': PretuiIcon312,
  table: PretuiIcon278,
  'table-2': PretuiIcon279,
  'table-alias': PretuiIcon280,
  'table-of-contents': PretuiIcon281,
  'table-options': PretuiIcon282,
  'table-properties': PretuiIcon283,
  'table-row': PretuiIcon284,
  tag: PretuiIcon285,
  tags: PretuiIcon286,
  terminal: PretuiIcon287,
  text: PretuiIcon288,
  'text-cursor-input': PretuiIcon289,
  'text-quote': PretuiIcon290,
  'thumbs-up': PretuiIcon291,
  timeline: PretuiIcon292,
  'toggle-left': PretuiIcon293,
  'toggle-right': PretuiIcon294,
  tools: PretuiIcon295,
  tooltip: PretuiIcon296,
  'trash-2': PretuiIcon313,
  'triangle-alert': PretuiIcon297,
  type: PretuiIcon298,
  user: PretuiIcon299,
  users: PretuiIcon300,
  variable: PretuiIcon301,
  video: PretuiIcon302,
  wallpaper: PretuiIcon303,
  wand: PretuiIcon304,
  'wand-sparkles': PretuiIcon305,
  window: PretuiIcon306,
  workflow: PretuiIcon307,
  'zoom-in': PretuiIcon308,
  'zoom-pan': PretuiIcon309,
  // Names Spec cards' `icon` fields store, each resolved to a boxel-icons
  // icon; a boxel-ui export name is stored data, so its key stays.
  AiBw: LegacyAperture,
  ArrowRight: LegacyArrowRight,
  ArrowUp: LegacyArrowUp,
  Atom: LegacyAtom,
  BoxelIcon: LegacyBox,
  Card: LegacyCreditCard,
  CardInstance: LegacyBookCopy,
  CaretDown: LegacyCaretDown,
  CheckMark: LegacyCheck,
  ChevronRight: LegacyChevronRight,
  Copy: LegacyCopy,
  DiagonalArrowLeftUp: LegacyArrowUpLeft,
  DropdownArrowDown: LegacyChevronDown,
  DropdownArrowFilled: LegacyCaretDown,
  Embedded: LegacyRectangleHorizontal,
  ExclamationCircle: LegacyCircleAlert,
  Eye: LegacyEye,
  Field: LegacyTextCursorInput,
  File: LegacyFile,
  FileAlert: LegacyFileAlert,
  Fitted: LegacyCropPortrait,
  Folder: LegacyFolder,
  Form: LegacyForm,
  FourLines: LegacyAlignJustify,
  Grid3x3: LegacyGrid3x3,
  Group: LegacyUsers,
  Head: LegacyShare2,
  HighlightIcon: LegacyHighlighter,
  IconCircle: LegacyCircle,
  IconCircleSelected: LegacyCircleDot,
  IconCode: LegacyCode,
  IconFunnel: LegacyFunnel,
  IconGlobe: LegacyGlobe,
  IconGrid: LegacyLayoutGrid,
  IconHexagon: LegacyHexagon,
  IconInherit: LegacyGitFork,
  IconLink: LegacyLink,
  IconList: LegacyList,
  IconMinusCircle: LegacyCircleMinus,
  IconPencil: LegacyPencil,
  IconPlus: LegacyPlus,
  IconPlusCircle: LegacyCirclePlus,
  IconPlusThin: LegacyPlus,
  IconSearch: LegacySearch,
  IconSearchThick: LegacySearch,
  IconTurnDownRight: LegacyCornerDownRight,
  ImagePlaceholder: LegacyImage,
  Isolated: LegacyRectangleVertical,
  LoadingIndicator: LegacyLoaderCircle,
  Lock: LegacyLock,
  Rows4: LegacyRows4,
  Send: LegacySend,
  Sparkle: LegacySparkle,
  StarFilled: LegacyStar,
  StarHalfFill: LegacyStarHalf,
  SuccessBordered: LegacyCircleCheck,
  ThreeDotsHorizontal: LegacyEllipsis,
  TriangleLeft: LegacyCaretLeft,
  TriangleRight: LegacyCaretRight,
  Warning: LegacyTriangleAlert,
  ArrowDown: LegacyArrowDown,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic component lookup
export function iconFor(name?: string | null): any {
  return name ? REGISTRY[name] : undefined;
}
