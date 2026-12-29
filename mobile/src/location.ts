import * as Location from 'expo-location';
import { Platform } from 'react-native';

export interface DeviceLocation {
  lng: number;
  lat: number;
  accuracy?: number;
}

const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

/** 手机 GPS 返回 WGS-84，高德地图用 GCJ-02，这里做标准偏移转换 */
export function wgs84ToGcj02(lng: number, lat: number): { lng: number; lat: number } {
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return { lng: lng + dLng, lat: lat + dLat };
}

const LOCATION_TIMEOUT_MS = 5000;

/** 获取手机当前位置（已转成高德用的 GCJ-02 坐标） */
export async function getCurrentLocation(): Promise<DeviceLocation> {
  if (Platform.OS === 'web') {
    throw new Error('Web 端不支持获取手机定位，请在 Android / iOS 上运行');
  }
  const perm = await Location.requestForegroundPermissionsAsync();
  if (!perm.granted) {
    throw new Error('没有定位权限，请在系统设置中允许 Cat 访问位置信息');
  }

  let position: Location.LocationObject | null = null;
  let firstError: unknown = null;
  try {
    position = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), LOCATION_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    firstError = err;
    position = null;
  }

  // 模拟器 / 无 GPS 信号时拿不到新的定位，退回最近一次已知位置
  if (!position) {
    try {
      position = await Location.getLastKnownPositionAsync({ maxAge: 30 * 60 * 1000 });
    } catch (err) {
      if (!firstError) firstError = err;
      position = null;
    }
  }
  if (!position) {
    const raw = firstError instanceof Error ? firstError.message : '';
    if (/google play|play services|not available|unavailable|gms/i.test(raw)) {
      throw new Error('当前设备缺少 Google Play 服务，无法获取定位（无 GMS 的模拟器常见），请换真机试试');
    }
    throw new Error('获取定位失败，请确认系统定位已开启');
  }

  const gcj = wgs84ToGcj02(position.coords.longitude, position.coords.latitude);
  return {
    lng: Number(gcj.lng.toFixed(6)),
    lat: Number(gcj.lat.toFixed(6)),
    accuracy: position.coords.accuracy ?? undefined,
  };
}
