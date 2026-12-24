/**
 * Practice questions for the local test server only. Each category has enough
 * easy, medium and hard questions for a full game (4 easy, 4 medium, 2 hard).
 * Some have five options (a to e) so those games get tested too.
 */
module.exports = {
  'General Knowledge': [
    ['easy', 'How many days are in a leap year?', { a: '364', b: '365', c: '366', d: '367' }, 'c'],
    ['easy', 'Which colour do you get by mixing blue and yellow?', { a: 'Green', b: 'Purple', c: 'Orange', d: 'Brown' }, 'a'],
    ['easy', 'How many sides does a hexagon have?', { a: 'Five', b: 'Six', c: 'Seven', d: 'Eight', e: 'Nine' }, 'b'],
    ['easy', 'What is the largest ocean on Earth?', { a: 'Atlantic', b: 'Indian', c: 'Arctic', d: 'Pacific' }, 'd'],
    ['easy', 'Which of these is a fruit?', { a: 'Carrot', b: 'Mango', c: 'Onion', d: 'Cabbage', e: 'Yam' }, 'b'],
    ['medium', 'Which planet is known as the Red Planet?', { a: 'Venus', b: 'Jupiter', c: 'Mars', d: 'Saturn' }, 'c'],
    ['medium', 'How many minutes are in a full day?', { a: '1,440', b: '1,200', c: '2,400', d: '1,040', e: '1,640' }, 'a'],
    ['medium', 'Who painted the Mona Lisa?', { a: 'Picasso', b: 'Van Gogh', c: 'Michelangelo', d: 'Leonardo da Vinci' }, 'd'],
    ['medium', 'What is the capital city of Canada?', { a: 'Toronto', b: 'Ottawa', c: 'Vancouver', d: 'Montreal' }, 'b'],
    ['medium', 'Which language has the most native speakers?', { a: 'English', b: 'Spanish', c: 'Mandarin Chinese', d: 'Hindi', e: 'Arabic' }, 'c'],
    ['hard', 'In which year did the first person walk on the Moon?', { a: '1965', b: '1969', c: '1972', d: '1959', e: '1975' }, 'b'],
    ['hard', 'What is the smallest country in the world by area?', { a: 'Monaco', b: 'San Marino', c: 'Vatican City', d: 'Malta' }, 'c'],
  ],
  Science: [
    ['easy', 'What gas do plants take in from the air?', { a: 'Oxygen', b: 'Carbon dioxide', c: 'Nitrogen', d: 'Helium' }, 'b'],
    ['easy', 'How many legs does a spider have?', { a: 'Six', b: 'Ten', c: 'Eight', d: 'Twelve', e: 'Four' }, 'c'],
    ['easy', 'What is H2O better known as?', { a: 'Salt', b: 'Air', c: 'Sugar', d: 'Water' }, 'd'],
    ['easy', 'Which organ pumps blood around the body?', { a: 'Heart', b: 'Lungs', c: 'Liver', d: 'Kidney' }, 'a'],
    ['easy', 'What force keeps us on the ground?', { a: 'Magnetism', b: 'Friction', c: 'Gravity', d: 'Wind', e: 'Light' }, 'c'],
    ['medium', 'What is the chemical symbol for gold?', { a: 'Go', b: 'Gd', c: 'Ag', d: 'Au' }, 'd'],
    ['medium', 'How many bones are in an adult human body?', { a: '206', b: '186', c: '226', d: '196', e: '216' }, 'a'],
    ['medium', 'Which part of the cell holds its genes?', { a: 'Membrane', b: 'Nucleus', c: 'Cytoplasm', d: 'Wall' }, 'b'],
    ['medium', 'What is the boiling point of water at sea level?', { a: '90°C', b: '110°C', c: '100°C', d: '120°C' }, 'c'],
    ['medium', 'Which planet has the most moons known today?', { a: 'Earth', b: 'Mars', c: 'Neptune', d: 'Saturn', e: 'Mercury' }, 'd'],
    ['hard', 'What is the speed of light, roughly, in km per second?', { a: '300,000', b: '150,000', c: '30,000', d: '3,000,000' }, 'a'],
    ['hard', 'Which element has the atomic number 1?', { a: 'Helium', b: 'Oxygen', c: 'Carbon', d: 'Lithium', e: 'Hydrogen' }, 'e'],
  ],
  Africa: [
    ['easy', 'What is the capital city of Nigeria?', { a: 'Lagos', b: 'Abuja', c: 'Kano', d: 'Ibadan' }, 'b'],
    ['easy', 'Which is the longest river in Africa?', { a: 'Congo', b: 'Niger', c: 'Nile', d: 'Zambezi', e: 'Orange' }, 'c'],
    ['easy', 'Mount Kilimanjaro is in which country?', { a: 'Kenya', b: 'Uganda', c: 'Ethiopia', d: 'Tanzania' }, 'd'],
    ['easy', 'What is the currency of Ghana?', { a: 'Cedi', b: 'Naira', c: 'Rand', d: 'Shilling' }, 'a'],
    ['easy', 'Which desert covers most of North Africa?', { a: 'Kalahari', b: 'Namib', c: 'Sahara', d: 'Gobi', e: 'Atacama' }, 'c'],
    ['medium', 'Which country has the largest population in Africa?', { a: 'Egypt', b: 'Ethiopia', c: 'Nigeria', d: 'DR Congo' }, 'c'],
    ['medium', 'Nelson Mandela became president of South Africa in which year?', { a: '1990', b: '1994', c: '1999', d: '1986', e: '2001' }, 'b'],
    ['medium', 'Which city is the capital of Kenya?', { a: 'Nairobi', b: 'Mombasa', c: 'Kisumu', d: 'Nakuru' }, 'a'],
    ['medium', 'Which country is home to the ancient city of Timbuktu?', { a: 'Niger', b: 'Senegal', c: 'Mauritania', d: 'Mali' }, 'd'],
    ['medium', 'Lake Victoria is shared by Uganda, Kenya and which other country?', { a: 'Rwanda', b: 'Tanzania', c: 'Burundi', d: 'Malawi', e: 'Zambia' }, 'b'],
    ['hard', 'Which African country was never colonised, apart from a short occupation?', { a: 'Liberia', b: 'Ethiopia', c: 'Morocco', d: 'Ghana' }, 'b'],
    ['hard', 'How many countries are there in Africa?', { a: '48', b: '50', c: '52', d: '54', e: '56' }, 'd'],
  ],
};
