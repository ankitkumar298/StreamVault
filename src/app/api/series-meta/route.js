export const runtime = 'nodejs';

function stripHtml(html = '') {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const isTrending = searchParams.get('trending') === '1';
  const rawQuery = (searchParams.get('q') || '').trim();

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5500);

  if (isTrending) {
    try {
      const tmdbKey = process.env.TMDB_API_KEY || '';
      if (tmdbKey) {
        const r = await fetch(
          `https://api.themoviedb.org/3/trending/all/week?api_key=${encodeURIComponent(tmdbKey)}`,
          { signal: ac.signal, next: { revalidate: 3600 } }
        );
        if (r.ok) {
          const d = await r.json();
          clearTimeout(timer);
          const items = (d.results || []).slice(0, 12).map((m) => ({
            id: m.id,
            title: m.title || m.name || '',
            overview: m.overview || '',
            rating: m.vote_average ? Number(m.vote_average.toFixed(1)) : null,
            year: (m.release_date || m.first_air_date || '').slice(0, 4),
            poster: m.poster_path ? `https://image.tmdb.org/t/p/w342${m.poster_path}` : '',
            backdrop: m.backdrop_path ? `https://image.tmdb.org/t/p/w780${m.backdrop_path}` : '',
            mediaType: m.media_type || 'tv',
          }));
          return Response.json({ items, source: 'tmdb' });
        }
      }
      // Fallback: live TVMaze schedule/popular shows (zero API key required)
      const res = await fetch('https://api.tvmaze.com/shows?page=0', {
        signal: ac.signal,
        next: { revalidate: 7200 },
      });
      clearTimeout(timer);
      if (!res.ok) return Response.json({ items: [] });
      const shows = await res.json();
      const items = shows
        .filter((s) => s?.image?.medium && s?.rating?.average >= 7.5)
        .sort((a, b) => (b.weight || 0) - (a.weight || 0))
        .slice(0, 12)
        .map((s) => ({
          id: s.id,
          title: s.name || '',
          overview: stripHtml(s.summary || ''),
          rating: s.rating?.average || null,
          year: (s.premiered || '').slice(0, 4),
          genres: s.genres || [],
          poster: s.image?.medium || '',
          backdrop: s.image?.original || s.image?.medium || '',
          mediaType: 'tv',
        }));
      return Response.json({ items, source: 'tvmaze' });
    } catch {
      clearTimeout(timer);
      return Response.json({ items: [] });
    }
  }

  if (!rawQuery || rawQuery.length < 2) {
    clearTimeout(timer);
    return Response.json({ matched: false, episodes: [] });
  }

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
    const showBackdrop = data?.image?.original || showImg;

    const episodes = rawEpisodes.map((ep) => ({
      season: Number(ep.season || 1),
      number: Number(ep.number || 0),
      name: ep.name || '',
      airdate: ep.airdate || '',
      runtime: Number(ep.runtime || 0),
      summary: stripHtml(ep.summary || ''),
      image: ep?.image?.medium || ep?.image?.original || showImg,
    }));

    return Response.json({
      matched: true,
      showName: data?.name || rawQuery,
      poster: showImg,
      backdrop: showBackdrop,
      rating: data?.rating?.average || null,
      genres: data?.genres || [],
      overview: stripHtml(data?.summary || ''),
      year: (data?.premiered || '').slice(0, 4),
      episodes,
    });
  } catch {
    clearTimeout(timer);
    return Response.json({ matched: false, episodes: [] });
  }
}
