import { Innertube } from 'youtubei.js';

async function test() {
  try {
    console.log('Initializing Innertube with TVHTML5 clientType...');
    const yt = await Innertube.create({
      clientType: 'TVHTML5'
    });
    
    console.log('Fetching basic info for video dQw4w9WgXcQ...');
    const video = await yt.getInfo('dQw4w9WgXcQ');
    
    console.log('Title:', video.basic_info.title);
    
    console.log('Choosing audio format...');
    const format = video.chooseFormat({ type: 'audio', quality: 'best' });
    console.log('Format selected:', format.mime_type, 'Bitrate:', format.bitrate);
    
    console.log('Starting stream download...');
    const stream = await video.download(format);
    
    stream.on('data', (chunk) => {
      console.log('Successfully received chunk of size:', chunk.length);
      console.log('youtubei.js with TVHTML5 client is fully functional! Success!');
      process.exit(0);
    });

    stream.on('error', (err) => {
      console.error('Stream error:', err);
      process.exit(1);
    });

    setTimeout(() => {
      console.log('Timeout waiting for stream data...');
      process.exit(1);
    }, 15000);
  } catch (error) {
    console.error('Error during test:', error);
    process.exit(1);
  }
}

test();
