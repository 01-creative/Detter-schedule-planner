/**
 * 兼容旧导入路径：实现已抽到 @/lib/use-media-query。
 *
 * 通知中心（顶栏外壳）和画板/目标栏/日历共用同一个断点判断，
 * 放在 lib 里避免 components/shell 反向依赖 features。旧路径继续可用。
 */
export { useIsMobile, useMediaQuery } from "@/lib/use-media-query";
