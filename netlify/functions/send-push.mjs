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

function normalizeTone(rawTone) {
  if (rawTone === 'direct' || rawTone === '음슴체') return 'direct';
  if (rawTone === 'friendly' || rawTone === '친근함') return 'friendly';
  return 'polite';
}

function getOutfitAndItemGuide(temp, tone) {
  if (typeof temp !== 'number') {
    if (tone === 'direct') return '날씨 정보 확인 및 외출 채비 필요';
    if (tone === 'friendly') return '오늘 날씨랑 옷차림 꼭 확인해 보세요~';
    return '오늘 날씨와 옷차림을 확인해 주세요.';
  }

  if (tone === 'direct') {
    if (temp <= 0) return '영하권 추위, 두꺼운 패딩·방한용품 필수';
    if (temp < 5) return '추운 기온, 패딩·코트 및 방한용품 필요';
    if (temp < 15) return '쌀쌀한 기온, 자켓·코트 등 겉옷 필요';
    if (temp < 23) return '선선한 기온, 가벼운 겉옷·긴바지 적합';
    return '더운 기온, 시원한 복장·수분 보충 필요';
  }

  if (tone === 'friendly') {
    if (temp <= 0) return '영하권 추위예요! 두꺼운 패딩 꼭 챙기세요~';
    if (temp < 5) return '날씨가 꽤 추워요! 따뜻한 외투 챙기세요~';
    if (temp < 15) return '쌀쌀한 기온이에요~ 겉옷 꼭 챙기세요!';
    if (temp < 23) return '선선하고 기분 좋은 기온이에요~ 겉옷 챙기세요!';
    return '기온이 높아서 더워요! 시원한 옷차림 챙기세요~';
  }

  if (temp <= 0) return '영하권 추위입니다. 두꺼운 패딩과 방한용품을 챙겨 주세요.';
  if (temp < 5) return '기온이 낮아 춥습니다. 따뜻한 외투를 챙겨 주세요.';
  if (temp < 15) return '쌀쌀한 날씨입니다. 자켓이나 코트 등 겉옷을 챙겨 주세요.';
  if (temp < 23) return '선선한 날씨입니다. 가벼운 겉옷을 준비해 주세요.';
  return '기온이 높고 더운 날씨입니다. 시원한 복장과 수분을 챙겨 주세요.';
}

async function fetchWeatherAndAir(includeDust) {
  const weatherUrl =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${LATITUDE}&longitude=${LONGITUDE}` +
    `&current=temperature_2m,relative_humidity_2m,precipitation,weather_code` +
    `&daily=temperature_2m_max,temperature_2m_min,uv_index_max` +
    `&timezone=${encodeURIComponent(TIMEZONE)}`;

  const weatherRes = await fetch(weatherUrl);
  if (!weatherRes.ok) {
    throw new Error(`날씨 조회 실패 (HTTP ${weatherRes.status})`);
  }
  const weatherData = await weatherRes.json();

  let dustText = null;
  if (includeDust) {
    try {
      const airUrl =
        `https://air-quality-api.open-meteo.com/v1/air-quality` +
        `?latitude=${LATITUDE}&longitude=${LONGITUDE}` +
        `&hourly=pm10,pm2_5` +
        `&timezone=${encodeURIComponent(TIMEZONE)}`;
      const airRes = await fetch(airUrl);
      if (airRes.ok) {
        const airData = await airRes.json();
        const pm10 = airData?.hourly?.pm10?.[0];
        const pm25 = airData?.hourly?.pm2_5?.[0];
        if (typeof pm10 === 'number' || typeof pm25 === 'number') {
          dustText = `미세먼지 PM10 ${pm10 ?? '-'}·PM2.5 ${pm25 ?? '-'}`;
        }
      }
    } catch (_) {
      // 대기질 조회 실패 시 기본 날씨 알림 발송은 계속 진행
    }
  }

  return { weatherData, dustText };
}

function buildPushPayload(weatherData, dustText, settings = {}) {
  const tone = normalizeTone(settings.tone);
  const includeUv = settings.includeUv !== undefined ? Boolean(settings.includeUv) : true;
  const includeHumidity =
    settings.includeHumidity !== undefined ? Boolean(settings.includeHumidity) : true;
  const includeDust = Boolean(settings.includeDust);

  const temp = weatherData?.current?.temperature_2m;
  const humidity = weatherData?.current?.relative_humidity_2m;
  const minT = weatherData?.daily?.temperature_2m_min?.[0];
  const maxT = weatherData?.daily?.temperature_2m_max?.[0];
  const uvMax = weatherData?.daily?.uv_index_max?.[0];

  const optionalParts = [];
  if (includeUv && uvMax !== undefined && uvMax !== null) {
    optionalParts.push(tone === 'direct' ? `자외선 최고 ${uvMax}` : `자외선 지수 ${uvMax}`);
  }
  if (includeHumidity && humidity !== undefined && humidity !== null) {
    optionalParts.push(`습도 ${humidity}%`);
  }
  if (includeDust && dustText) {
    optionalParts.push(dustText);
  }

  const guide = getOutfitAndItemGuide(temp, tone);
  const extrasJoined = optionalParts.length ? ` · ${optionalParts.join(' · ')}` : '';

  const title =
    tone === 'direct'
      ? '오늘의 날씨 요약'
      : tone === 'friendly'
        ? '오늘의 날씨 비서~'
        : '오늘의 날씨 비서';

  const body =
    tone === 'direct'
      ? `서울 현재 ${temp ?? '-'}°C (최저 ${minT ?? '-'}° / 최고 ${maxT ?? '-'}°)${extrasJoined} · ${guide}`
      : tone === 'friendly'
        ? `오늘 서울 현재 ${temp ?? '-'}°C (최저 ${minT ?? '-'}° / 최고 ${maxT ?? '-'}°)${extrasJoined}! ${guide}`
        : `서울 현재 ${temp ?? '-'}°C (최저 ${minT ?? '-'}° / 최고 ${maxT ?? '-'}°)${extrasJoined}. ${guide}`;

  return JSON.stringify({
    title,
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

      const { weatherData, dustText } = await fetchWeatherAndAir(Boolean(settings.includeDust));
      const payload = buildPushPayload(weatherData, dustText, settings);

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
