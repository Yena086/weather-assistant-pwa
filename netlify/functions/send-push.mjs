import webpush from 'web-push';

const LATITUDE = 37.5665;
const LONGITUDE = 126.9780;
const TIMEZONE = 'Asia/Seoul';
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const SUB_INDEX_KEY = 'weather_push:endpoints';

function configureWebPush() {
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    throw new Error('VAPID_PUBLIC_KEY 또는 VAPID_PRIVATE_KEY 환경 변수가 없습니다.');
  }
  webpush.setVapidDetails(
    VAPID_SUBJECT || 'mailto:admin@example.com',
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
  );
}

async function redisCommand(command) {
  if (!REDIS_URL || !REDIS_TOKEN) {
    throw new Error('UPSTASH_REDIS_REST_URL 또는 UPSTASH_REDIS_REST_TOKEN 환경 변수가 없습니다.');
  }
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Upstash Redis 요청 실패 (HTTP ${res.status}): ${errText}`);
  }
  const data = await res.json();
  return data.result;
}

function makeRecordKey(endpoint) {
  const encoded = Buffer.from(endpoint).toString('base64url');
  return `weather_push:sub:${encoded}`;
}

function getSeoulHourSlotKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = {};
  parts.forEach((p) => {
    if (p.type !== 'literal') map[p.type] = p.value;
  });

  return `${map.year}-${map.month}-${map.day}T${map.hour}:00`;
}

function findHourIndexByTimeArray(times) {
  if (!Array.isArray(times) || times.length === 0) {
    return 0;
  }

  const targetKey = getSeoulHourSlotKey();
  const exactIdx = times.findIndex((t) => typeof t === 'string' && t.slice(0, 16) === targetKey);
  if (exactIdx !== -1) {
    return exactIdx;
  }

  const targetComparable = targetKey.replace('T', ' ');
  const nextIdx = times.findIndex(
    (t) => typeof t === 'string' && t.slice(0, 16).replace('T', ' ') >= targetComparable
  );
  if (nextIdx !== -1) {
    return nextIdx;
  }

  return Math.min(new Date().getHours(), times.length - 1);
}

function getCurrentKstHm(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = {};
  parts.forEach((p) => {
    if (p.type !== 'literal') map[p.type] = p.value;
  });
  return `${map.hour}:${map.minute}`;
}

function getWeatherInfo(code) {
  if (code === 0) return { text: '맑음', isSnow: false, isRain: false };
  if ([1, 2].includes(code)) return { text: '구름 조금', isSnow: false, isRain: false };
  if (code === 3) return { text: '흐림', isSnow: false, isRain: false };
  if ([51, 53, 55, 61, 63, 65, 80, 81, 82].includes(code)) return { text: '비', isSnow: false, isRain: true };
  if ([71, 73, 75, 77, 85, 86].includes(code)) return { text: '눈', isSnow: true, isRain: false };
  if ([45, 48].includes(code)) return { text: '안개', isSnow: false, isRain: false };
  return { text: '기타 날씨', isSnow: false, isRain: false };
}

function getDustGradeOnly(airData) {
  const hourly = airData?.hourly;
  if (!hourly || !Array.isArray(hourly.time) || hourly.time.length === 0) {
    return '보통';
  }

  const idx = findHourIndexByTimeArray(hourly.time);
  const pm10 = typeof hourly.pm10?.[idx] === 'number' && !Number.isNaN(hourly.pm10[idx])
    ? hourly.pm10[idx]
    : null;
  const pm25 = typeof hourly.pm2_5?.[idx] === 'number' && !Number.isNaN(hourly.pm2_5[idx])
    ? hourly.pm2_5[idx]
    : null;

  if (pm10 === null && pm25 === null) {
    return '보통';
  }

  let score = 0;
  if (pm25 !== null) {
    if (pm25 > 75) score = Math.max(score, 3);
    else if (pm25 > 35) score = Math.max(score, 2);
    else if (pm25 > 15) score = Math.max(score, 1);
  }
  if (pm10 !== null) {
    if (pm10 > 150) score = Math.max(score, 3);
    else if (pm10 > 80) score = Math.max(score, 2);
    else if (pm10 > 30) score = Math.max(score, 1);
  }

  return ['좋음', '보통', '나쁨', '매우 나쁨'][score];
}

async function fetchWeatherAndAir() {
  const weatherUrl =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${LATITUDE}&longitude=${LONGITUDE}` +
    `&current=temperature_2m,precipitation,weather_code` +
    `&hourly=precipitation_probability` +
    `&daily=temperature_2m_max,temperature_2m_min,uv_index_max,weather_code` +
    `&timezone=${encodeURIComponent(TIMEZONE)}`;

  const airUrl =
    `https://air-quality-api.open-meteo.com/v1/air-quality` +
    `?latitude=${LATITUDE}&longitude=${LONGITUDE}` +
    `&hourly=pm10,pm2_5` +
    `&timezone=${encodeURIComponent(TIMEZONE)}`;

  const [weatherRes, airRes] = await Promise.allSettled([
    fetch(weatherUrl),
    fetch(airUrl),
  ]);

  if (weatherRes.status !== 'fulfilled' || !weatherRes.value.ok) {
    const code = weatherRes.status === 'fulfilled' ? `HTTP ${weatherRes.value.status}` : '네트워크 오류';
    throw new Error(`날씨 조회 실패 (${code})`);
  }

  const weatherData = await weatherRes.value.json();
  let airData = null;
  if (airRes.status === 'fulfilled' && airRes.value.ok) {
    airData = await airRes.value.json();
  }

  return { weatherData, airData };
}

function buildPushPayload(weatherData, airData) {
  const current = weatherData?.current || {};
  const daily = weatherData?.daily || {};
  const hourly = weatherData?.hourly || {};

  const temp = typeof current.temperature_2m === 'number' ? current.temperature_2m : null;
  const minT = typeof daily.temperature_2m_min?.[0] === 'number' ? daily.temperature_2m_min[0] : null;
  const maxT = typeof daily.temperature_2m_max?.[0] === 'number' ? daily.temperature_2m_max[0] : null;
  const uvMax = typeof daily.uv_index_max?.[0] === 'number' ? daily.uv_index_max[0] : null;

  const weather = getWeatherInfo(current.weather_code);
  const hasSnow = weather.isSnow || [71, 73, 75, 77, 85, 86].includes(daily.weather_code?.[0]);
  const hasRain = weather.isRain || (typeof current.precipitation === 'number' && current.precipitation > 0);

  const hourIdx = findHourIndexByTimeArray(hourly.time);
  const rainProb = Array.isArray(hourly.precipitation_probability)
    ? (hourly.precipitation_probability[hourIdx] ?? hourly.precipitation_probability[0] ?? 0)
    : 0;
  const highRainProb = typeof rainProb === 'number' && rainProb >= 60;
  const isRainy = hasRain || highRainProb;

  const dustGrade = getDustGradeOnly(airData);
  const isBadDust = dustGrade === '나쁨' || dustGrade === '매우 나쁨';

  const clothes = [];
  const items = [];

  if (temp !== null) {
    if (temp <= 0) {
      clothes.push('두꺼운 패딩', '목도리');
      items.push('보온 텀블러');
    } else if (temp < 5) {
      clothes.push('패딩 또는 두꺼운 코트', '목도리');
      items.push('보습 립밤');
    } else if (temp < 15) {
      clothes.push('자켓, 가디건 또는 코트', '긴팔');
    } else if (temp < 23) {
      clothes.push('가벼운 겉옷', '긴바지');
    } else {
      clothes.push('반팔 또는 얇은 옷');
      items.push('생수');
    }
  }

  if (isRainy) {
    items.unshift('우산');
  }
  if (hasSnow) {
    items.push('장갑');
  }
  if (uvMax !== null && uvMax >= 8) {
    items.push('자외선 차단제', '양산');
  } else if (uvMax !== null && uvMax >= 6) {
    items.push('자외선 차단제');
  }
  if (isBadDust) {
    items.push('마스크');
  }

  const safeClothes = [...new Set(clothes)];
  const safeItems = [...new Set(items)].filter((item) => !item.includes('목도리'));

  const rainNotice = isRainy ? '비가 내리니 우산을 챙기세요' : '';
  const weatherSummary = `현재 ${temp ?? '-'}°C (최고 ${maxT ?? '-'}°C / 최저 ${minT ?? '-'}°C), 날씨: ${weather.text}, 미세먼지: ${dustGrade}`;
  const guideSummary = `추천 옷차림: ${safeClothes.length ? safeClothes.join(', ') : '기본 차림'} / 준비물: ${safeItems.length ? safeItems.join(', ') : '없음'}`;

  const body = [rainNotice, weatherSummary, guideSummary].filter(Boolean).join(' · ');

  return JSON.stringify({
    title: '오늘의 날씨 비서',
    body,
    url: './index.html',
  });
}

export default async (request) => {
  try {
    configureWebPush();

    const urlObj = new URL(request.url);
    const forceSend = urlObj.searchParams.get('force') === 'true';
    const currentHm = getCurrentKstHm();

    const endpoints = (await redisCommand(['SMEMBERS', SUB_INDEX_KEY])) || [];
    const results = [];

    for (const endpoint of endpoints) {
      const raw = await redisCommand(['GET', makeRecordKey(endpoint)]);
      if (!raw) continue;

      const record = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const settings = record.settings || {};
      const alarms = Array.isArray(settings.alarms) ? settings.alarms : [];
      const isMatched = forceSend || (settings.alertEnabled !== false && alarms.includes(currentHm));

      if (!isMatched) {
        results.push({ endpoint, status: 'skipped_time', currentHm, alarms });
        continue;
      }

      const { weatherData, airData } = await fetchWeatherAndAir();
      const payload = buildPushPayload(weatherData, airData);

      try {
        await webpush.sendNotification(record.subscription, payload);
        results.push({ endpoint, status: 'sent', time: currentHm });
      } catch (err) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          await redisCommand(['DEL', makeRecordKey(endpoint)]);
          await redisCommand(['SREM', SUB_INDEX_KEY, endpoint]);
          results.push({ endpoint, status: 'expired_removed' });
        } else {
          results.push({ endpoint, status: 'error', reason: err.message });
        }
      }
    }

    return new Response(JSON.stringify({ ok: true, currentHm, forceSend, results }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || '푸시 발송 오류' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
};
