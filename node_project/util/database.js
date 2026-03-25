const Sequelize = require('sequelize');
const sequelize=new Sequelize('node-complete','root','Catacombs@2802',{
    dialect:'mysql',
    host:'localhost'
})
module.exports=sequelize
