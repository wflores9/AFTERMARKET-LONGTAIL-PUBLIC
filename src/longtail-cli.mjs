#!/usr/bin/env node
// Start the Long Tail research terminal: npm run longtail
// Live CoinGecko Pro data plus the persistent local store (data/longtail/).
import {start} from './longtail/server.mjs';
import {openLocalStore} from './longtail/local-store.mjs';
try{
  const store=process.env.LT_NO_STORE?null:await openLocalStore();
  const {url}=await start({store});
  console.log('AFTERMARKET Long Tail terminal at '+url+' (live CoinGecko Pro data'+(store?', persistent store':'')+')');
}catch(e){
  console.error(e.message);
  process.exit(1);
}
