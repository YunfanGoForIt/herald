// Layout-preserving shimmer placeholder for async content; respects prefers-reduced-motion.
import { createElement, type CSSProperties } from 'react';

export interface SkeletonProps {
  width?: number | string;
  height?: number | string;
  radius?: number | string;
  circle?: boolean;
  className?: string;
  style?: CSSProperties;
}

export function Skeleton({ width, height, radius, circle, className, style }: SkeletonProps) {
  const w = circle ? (width ?? height ?? 32) : (width ?? '100%');
  const h = circle ? (height ?? width ?? 32) : (height ?? 14);
  const inlineStyle: CSSProperties = {
    width: w,
    height: h,
    ...style,
    ...(width !== undefined ? { width: w } : {}),
    ...(height !== undefined ? { height: h } : {}),
    ...(circle && (width !== undefined || height !== undefined) ? { width: w, height: h } : {}),
    ...(!circle && radius !== undefined ? { borderRadius: radius } : {}),
  };
  return createElement('span', {
    'aria-hidden': 'true',
    className: `skeleton${circle ? ' skeleton-circle' : ''}${className ? ' ' + className : ''}`,
    style: inlineStyle,
  });
}
