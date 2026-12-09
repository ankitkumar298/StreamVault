export const runtime = 'nodejs';

function stripHtml(html = '') {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const rawQuery = (searchParams.get('q') || '').trim();
  if (!rawQuery || rawQuery.length < 2) {
    return Response.json({ matched: false, episodes: [] });
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);

  try {
    const res = await fetch(
      `https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(rawQuery)}&embed=episodes`,
      { signal: ac.signal, next: { revalidate: 3600 } }
    );
    clearTimeout(timer);
    if (!res.ok) {
      return Response.json({ matched: false, episodes: [] });
    }
    const data = await res.json();
    const rawEpisodes = data?._embedded?.episodes || [];
    const showImg = data?.image?.medium || data?.image?.original || '';

    const episodes = rawEpisodes.map((ep) => ({
      season: Number(ep.season || 1),
      number: Number(ep.number || 0),
      name: ep.name || '',
      airdate: ep.airdate || '',
      runtime: Number(ep.runtime || data?.runtime || 0),
      summary: stripHtml(ep.summary || ''),
      image: ep?.image?.medium || ep?.image?.original || showImg,
    }));

    return Response.json({
      matched: true,
      showName: data?.name || rawQuery,
      episodes,
    });
  } catch {
    clearTimeout(timer);
    return Response.json({ matched: false, episodes: [] });
  }
}
