// Runs server-side on Netlify — this is the only place the client secret
// ever touches. The browser posts either an authorization code (first
// sign-in) or a refresh token (later token renewals); this function does
// the actual exchange with Google and hands back only what the browser
// needs.

exports.handler = async function(event){
  if(event.httpMethod !== 'POST'){
    return { statusCode: 405, body: 'Method not allowed' };
  }

  let payload;
  try{
    payload = JSON.parse(event.body);
  }catch(e){
    return { statusCode: 400, body: 'Invalid JSON body' };
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if(!clientId || !clientSecret){
    return { statusCode: 500, body: 'Server missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET env vars' };
  }

  const form = new URLSearchParams();
  form.set('client_id', clientId);
  form.set('client_secret', clientSecret);

  if(payload.grant_type === 'refresh_token'){
    if(!payload.refresh_token) return { statusCode: 400, body: 'Missing refresh_token' };
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', payload.refresh_token);
  }else{
    // authorization_code — first-time exchange
    if(!payload.code || !payload.code_verifier || !payload.redirect_uri){
      return { statusCode: 400, body: 'Missing code, code_verifier, or redirect_uri' };
    }
    form.set('grant_type', 'authorization_code');
    form.set('code', payload.code);
    form.set('code_verifier', payload.code_verifier);
    form.set('redirect_uri', payload.redirect_uri);
  }

  try{
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    const data = await res.json();

    if(!res.ok){
      return { statusCode: res.status, body: JSON.stringify({ error: data.error_description || data.error || 'Token exchange failed' }) };
    }

    // Only pass through what the browser actually needs — never echo
    // the client secret back, obviously, and no need to pass token_type etc.
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_token: data.access_token,
        refresh_token: data.refresh_token, // present on first exchange, absent on refresh
        expires_in: data.expires_in
      })
    };
  }catch(err){
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
