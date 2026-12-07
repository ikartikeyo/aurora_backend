import { YtdlCore } from '@ybd-project/ytdl-core';
const ytdl = new YtdlCore();

async function test() {
  try {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    console.log('Fetching info for', url);
    const info = await ytdl.getFullInfo(url);
    console.log('Title:', info.videoDetails.title);
    
    console.log('Streaming...');
    const stream = await ytdl.download(url, { filter: 'audioonly', quality: 'highestaudio' });
    stream.on('data', (chunk) => {
      console.log('Received chunk size:', chunk.length);
      console.log('SUCCESS! @ybd-project/ytdl-core works!');
      process.exit(0);
    });
    
    stream.on('error', (err) => {
      console.error('Stream error:', err);
      process.exit(1);
    });
  } catch (err) {
    console.error('Error:', err);
    process.exit(1);
  }
}

test();
