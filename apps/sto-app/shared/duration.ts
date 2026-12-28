/** 把秒数写成人能读的时长，前后端共用 */
export const span = (s: number) => s >= 86400 ? `${+(s / 86400).toFixed(1)} 天` : s >= 3600 ? `${+(s / 3600).toFixed(1)} 小时` : s >= 60 ? `${+(s / 60).toFixed(1)} 分钟` : `${s} 秒`;
